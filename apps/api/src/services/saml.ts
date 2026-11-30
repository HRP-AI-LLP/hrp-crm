/**
 * SAML 2.0 Web SSO (SP side) — the bits that touch XML and signatures. The database, user
 * resolution and session issuing stay in sso.ts / auth.ts; this module only builds the
 * AuthnRequest and validates an IdP's SAMLResponse.
 *
 * Security posture:
 *  - Signatures are verified with `xml-crypto` against the IdP certificate the admin configured.
 *    The embedded KeyInfo is NEVER trusted (getCertFromKeyInfo returns null), so an attacker cannot
 *    present their own certificate.
 *  - Signature-wrapping is defeated by reading identity claims ONLY from the canonical XML that
 *    `getSignedReferences()` returns — i.e. the exact bytes that were cryptographically signed —
 *    never from the untrusted response document. If no signed reference contains an <Assertion>,
 *    the response is rejected.
 *  - Encrypted assertions are refused (we do not hold an SP decryption key), with a clear message.
 *  - Conditions (NotBefore/NotOnOrAfter), AudienceRestriction, SubjectConfirmation Recipient and
 *    InResponseTo are all checked. HTTP-Redirect binding is used outbound; HTTP-POST inbound.
 */
import { DOMParser } from '@xmldom/xmldom';
import { SignedXml } from 'xml-crypto';
import xpath from 'xpath';
import { unauthorized } from '../lib/errors';

const NS = {
  samlp: 'urn:oasis:names:tc:SAML:2.0:protocol',
  saml: 'urn:oasis:names:tc:SAML:2.0:assertion',
  ds: 'http://www.w3.org/2000/09/xmldsig#',
};
const sel = xpath.useNamespaces(NS);
/** xpath.select returns a union; our queries are node-sets, so narrow to Node[] and take the first. */
const nodes = (expr: string, ctx: Node): Node[] => sel(expr, ctx) as unknown as Node[];
const first = (expr: string, ctx: Node): Element | undefined => nodes(expr, ctx)[0] as unknown as Element | undefined;
const SUCCESS = 'urn:oasis:names:tc:SAML:2.0:status:Success';

export interface SamlSpConfig {
  /** IdP EntityID — must equal the Issuer in the response. */
  idpEntityId: string;
  /** IdP single sign-on URL (HTTP-Redirect binding). */
  ssoUrl: string;
  /** IdP signing certificate (PEM, or bare base64 DER). */
  cert: string;
  /** This SP's EntityID (audience) and ACS URL. */
  spEntityId: string;
  acsUrl: string;
}

export interface SamlProfile {
  email: string;
  name: string;
  nameId: string;
  inResponseTo: string | null;
}

/* ───────── outbound: AuthnRequest + HTTP-Redirect binding ───────── */

const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function deflateRaw(input: string): Promise<Uint8Array> {
  // SAML HTTP-Redirect binding uses raw DEFLATE (no zlib header). CompressionStream is a Workers-native Web API.
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  void writer.write(new TextEncoder().encode(input));
  void writer.close();
  const buf = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(buf);
}
const toB64 = (bytes: Uint8Array) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};

/** Build a SAML AuthnRequest and the IdP redirect URL. Returns the request id (store it for InResponseTo). */
export async function buildAuthnRedirect(cfg: SamlSpConfig, requestId: string, relayState: string): Promise<string> {
  const issueInstant = new Date().toISOString();
  const xml =
    `<samlp:AuthnRequest xmlns:samlp="${NS.samlp}" xmlns:saml="${NS.saml}" ` +
    `ID="${requestId}" Version="2.0" IssueInstant="${issueInstant}" ` +
    `Destination="${xmlEscape(cfg.ssoUrl)}" AssertionConsumerServiceURL="${xmlEscape(cfg.acsUrl)}" ` +
    `ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST">` +
    `<saml:Issuer>${xmlEscape(cfg.spEntityId)}</saml:Issuer>` +
    `<samlp:NameIDPolicy Format="urn:oasis:names:tc:SAML:2.0:nameid-format:emailAddress" AllowCreate="true"/>` +
    `</samlp:AuthnRequest>`;
  const encoded = toB64(await deflateRaw(xml));
  const sep = cfg.ssoUrl.includes('?') ? '&' : '?';
  return `${cfg.ssoUrl}${sep}SAMLRequest=${encodeURIComponent(encoded)}&RelayState=${encodeURIComponent(relayState)}`;
}

/** SP metadata XML an admin can hand to their IdP. */
export function spMetadata(cfg: Pick<SamlSpConfig, 'spEntityId' | 'acsUrl'>): string {
  return (
    `<?xml version="1.0"?>` +
    `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${xmlEscape(cfg.spEntityId)}">` +
    `<md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">` +
    `<md:NameIDFormat>urn:oasis:names:tc:SAML:2.0:nameid-format:emailAddress</md:NameIDFormat>` +
    `<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${xmlEscape(cfg.acsUrl)}" index="0" isDefault="true"/>` +
    `</md:SPSSODescriptor></md:EntityDescriptor>`
  );
}

/* ───────── inbound: validate a SAMLResponse ───────── */

function toPem(cert: string): string {
  const c = cert.trim();
  if (c.includes('BEGIN CERTIFICATE')) return c;
  const body = c.replace(/\s+/g, '').match(/.{1,64}/g)?.join('\n') ?? '';
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----`;
}

const text = (node: unknown): string => {
  const n = node as { textContent?: string | null; nodeValue?: string | null } | null;
  return (n?.textContent ?? n?.nodeValue ?? '').trim();
};
const attr = (node: unknown, name: string): string => {
  const el = node as { getAttribute?: (n: string) => string | null } | null;
  return el?.getAttribute?.(name)?.trim() ?? '';
};

/**
 * Verify every <ds:Signature> against the configured cert and return the canonical XML of the
 * references that validated. Throws if any signature present fails to verify.
 */
function verifiedSignedXml(doc: Document, xml: string, pem: string): string[] {
  const sigNodes = nodes("//*[local-name()='Signature' and namespace-uri()='" + NS.ds + "']", doc);
  if (!sigNodes.length) throw unauthorized('The SAML response was not signed');
  const signed: string[] = [];
  for (const sigNode of sigNodes) {
    const sig = new SignedXml({ publicCert: pem, getCertFromKeyInfo: () => null });
    sig.loadSignature(sigNode as Parameters<SignedXml['loadSignature']>[0]);
    let ok = false;
    try {
      ok = sig.checkSignature(xml);
    } catch (e) {
      throw unauthorized(`The SAML signature could not be verified: ${(e as Error).message}`);
    }
    if (!ok) throw unauthorized('The SAML signature is invalid');
    for (const r of sig.getSignedReferences()) signed.push(r);
  }
  return signed;
}

/** Find the single <saml:Assertion> inside a (signed) XML fragment, or null. */
function assertionIn(fragment: string): Element | null {
  let frag: Document;
  try {
    frag = new DOMParser().parseFromString(fragment, 'text/xml') as unknown as Document;
  } catch {
    return null;
  }
  const root = frag.documentElement as unknown as Element | null;
  if (root && root.localName === 'Assertion' && root.namespaceURI === NS.saml) return root;
  const found = nodes("//saml:Assertion", frag as unknown as Node);
  return found.length === 1 ? (found[0] as unknown as Element) : found.length > 1 ? null : null;
}

function checkConditions(assertion: Element, cfg: SamlSpConfig, now: number, skewMs: number) {
  const conds = first("./saml:Conditions", assertion);
  if (conds) {
    const nb = attr(conds, 'NotBefore');
    const noa = attr(conds, 'NotOnOrAfter');
    if (nb && now + skewMs < Date.parse(nb)) throw unauthorized('The SAML assertion is not yet valid');
    if (noa && now - skewMs >= Date.parse(noa)) throw unauthorized('The SAML assertion has expired');
    const audiences = nodes(".//saml:AudienceRestriction/saml:Audience", conds).map(text);
    if (audiences.length && !audiences.includes(cfg.spEntityId)) throw unauthorized('The SAML assertion is for a different audience');
  }
}

function checkSubject(assertion: Element, cfg: SamlSpConfig, now: number, skewMs: number, expectedInResponseTo: string | null): string | null {
  // SubjectConfirmationData: Recipient must be our ACS, must not be expired, and InResponseTo must match our request.
  const scd = first("./saml:Subject/saml:SubjectConfirmation/saml:SubjectConfirmationData", assertion);
  let inResponseTo: string | null = null;
  if (scd) {
    const recipient = attr(scd, 'Recipient');
    if (recipient && recipient !== cfg.acsUrl) throw unauthorized('The SAML assertion was issued for a different endpoint');
    const noa = attr(scd, 'NotOnOrAfter');
    if (noa && now - skewMs >= Date.parse(noa)) throw unauthorized('The SAML assertion has expired');
    inResponseTo = attr(scd, 'InResponseTo') || null;
  }
  if (expectedInResponseTo && inResponseTo && inResponseTo !== expectedInResponseTo) throw unauthorized('The SAML response does not match this sign-in attempt');
  return inResponseTo;
}

const EMAIL_ATTRS = new Set([
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
  'urn:oid:0.9.2342.19200300.100.1.3',
  'mail',
  'email',
  'emailaddress',
  'user.email',
]);
const NAME_ATTRS = new Set([
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/displayname',
  'urn:oid:2.16.840.1.113730.3.1.241',
  'displayname',
  'name',
]);
const GIVEN_ATTRS = new Set(['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname', 'urn:oid:2.5.4.42', 'givenname', 'firstname', 'first_name']);
const SURNAME_ATTRS = new Set(['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname', 'urn:oid:2.5.4.4', 'surname', 'lastname', 'last_name']);

function readAttributes(assertion: Element): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of nodes(".//saml:AttributeStatement/saml:Attribute", assertion) as unknown as Element[]) {
    const name = (attr(a, 'Name') || attr(a, 'FriendlyName')).toLowerCase();
    const values = nodes("./saml:AttributeValue", a);
    const v = values.map(text).find(Boolean);
    if (name && v && !out.has(name)) out.set(name, v);
  }
  return out;
}

const looksLikeEmail = (s: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);

/**
 * Validate a base64 SAMLResponse. Returns the identity profile or throws an unauthorized error.
 * `expectedInResponseTo` is the AuthnRequest id we generated for this attempt (null to skip).
 */
export function validateSamlResponse(samlResponseB64: string, cfg: SamlSpConfig, expectedInResponseTo: string | null, clockSkewMs = 120_000): SamlProfile {
  let xml: string;
  try {
    xml = new TextDecoder().decode(Uint8Array.from(atob(samlResponseB64.trim()), (ch) => ch.charCodeAt(0)));
  } catch {
    throw unauthorized('The SAML response could not be decoded');
  }
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(xml, 'text/xml') as unknown as Document;
  } catch {
    throw unauthorized('The SAML response is not valid XML');
  }

  if (nodes("//saml:EncryptedAssertion", doc).length) throw unauthorized('Encrypted SAML assertions are not supported — turn off assertion encryption for this app at your identity provider');

  // top-level status (sanity gate; the trusted identity comes from the signed assertion below)
  const statusCode = first("//samlp:Status/samlp:StatusCode", doc);
  if (statusCode && attr(statusCode, 'Value') !== SUCCESS) throw unauthorized('The identity provider did not approve the sign-in');

  // verify signatures and read identity ONLY from signed bytes
  const pem = toPem(cfg.cert);
  const signedFragments = verifiedSignedXml(doc, xml, pem);
  let assertion: Element | null = null;
  for (const frag of signedFragments) {
    const a = assertionIn(frag);
    if (a) {
      assertion = a;
      break;
    }
  }
  if (!assertion) throw unauthorized('No signed SAML assertion was found in the response');

  // issuer of the assertion must be the configured IdP
  const issuer = text(first("./saml:Issuer", assertion));
  if (!issuer || issuer !== cfg.idpEntityId) throw unauthorized('The SAML assertion came from an unexpected identity provider');

  const now = Date.now();
  checkConditions(assertion, cfg, now, clockSkewMs);
  const inResponseTo = checkSubject(assertion, cfg, now, clockSkewMs, expectedInResponseTo);

  const nameId = text(first("./saml:Subject/saml:NameID", assertion));
  const attrs = readAttributes(assertion);
  let email = '';
  for (const [k, v] of attrs) if (EMAIL_ATTRS.has(k) && looksLikeEmail(v)) { email = v; break; }
  if (!email && looksLikeEmail(nameId)) email = nameId;
  if (!email) throw unauthorized('The SAML assertion did not include an email address');
  email = email.trim().toLowerCase();

  let name = '';
  for (const [k, v] of attrs) if (NAME_ATTRS.has(k)) { name = v; break; }
  if (!name) {
    let given = '';
    let surname = '';
    for (const [k, v] of attrs) {
      if (!given && GIVEN_ATTRS.has(k)) given = v;
      if (!surname && SURNAME_ATTRS.has(k)) surname = v;
    }
    name = [given, surname].filter(Boolean).join(' ');
  }
  if (!name) name = email;

  return { email, name: name.slice(0, 160), nameId: nameId || email, inResponseTo };
}
