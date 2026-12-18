/**
 * The workspace assistant: ask anything about the workspace, or ask it to do something. It reads
 * as you, and every change it suggests appears as a card you approve (or edit, or reject) before
 * it runs — as you, with your permissions.
 *
 *   AssistantLauncher  the ✦ button on every page, opening a side panel
 *   AssistantPage      /assistant: all your chats
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { del, get, post, postAudio, postBlob, upload } from '../../lib/api';
import { localChat, localFor, localImage, localVideo, localVisionText } from '../../lib/localai';
import { parthDiagnostics, parthLog } from '../../lib/parthlog';
import { relative } from '../../lib/format';
import { Markdown } from '../Markdown';
import { Modal, Spinner, useToast } from '../ui';
import { useAuth } from '../../lib/auth';

type Json = Record<string, any>;
type Thread = { thread: Json; messages: Json[]; actions: Json[] };

const SUGGESTIONS = [
  'I have an idea for an app — build it for me (attach any notes or sketches with 📎)',
  'What is due this week across my projects?',
  'Plan the next sprint for my project from the backlog',
  'Which leads have I not followed up on in 7 days?',
  'Create a milestone for UAT sign-off next Friday',
  'Summarise the open bugs reported on WhatsApp',
  'Log 2 hours today on my current task',
];

function Steps({ steps }: { steps?: Json[] }) {
  if (!steps?.length) return null;
  const finds = steps.filter((s) => s.kind === 'find').length;
  const reads = steps.filter((s) => s.kind === 'read');
  const failed = reads.filter((s) => s.status && s.status >= 400).length;
  return (
    <div className="asst-steps" title={steps.map((s) => (s.kind === 'find' ? `searched "${s.detail}"` : `read ${s.detail} (${s.status})`)).join('\n')}>
      {reads.length ? `Looked at ${reads.length} thing${reads.length === 1 ? '' : 's'}` : 'Searched'}
      {finds ? ` · searched ${finds}×` : ''}
      {failed ? ` · ${failed} not accessible` : ''}
    </div>
  );
}

function ActionCard({ a, busy, onApprove, onReject }: { a: Json; busy: boolean; onApprove: (body?: unknown) => void; onReject: () => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(() => (a.body == null ? '' : JSON.stringify(a.body, null, 2)));
  const [bad, setBad] = useState(false);
  const pending = a.status === 'proposed';
  const verb = { POST: 'Create', PUT: 'Update', PATCH: 'Change', DELETE: 'Delete' }[a.method as string] ?? a.method;
  const approve = () => {
    if (!open || a.body == null) return onApprove();
    try {
      onApprove(text.trim() ? JSON.parse(text) : null);
    } catch {
      setBad(true);
    }
  };
  return (
    <div className={`asst-action ${a.status}`}>
      <div className="spread" style={{ gap: 8, alignItems: 'flex-start' }}>
        <div style={{ minWidth: 0 }}>
          <span className={`chip ${a.method === 'DELETE' ? 'bad' : 'info'}`}>{verb}</span> <b>{a.summary}</b>
          <div className="muted small asst-path">
            {a.method} {a.path}
          </div>
        </div>
        {a.status !== 'proposed' && (
          <span className={`chip ${a.status === 'done' ? 'good' : a.status === 'failed' ? 'bad' : ''}`}>{a.status === 'done' ? '✓ done' : a.status === 'failed' ? 'failed' : a.status === 'running' ? 'running…' : 'rejected'}</span>
        )}
      </div>
      {a.error && <div className="small" style={{ color: 'var(--bad)' }}>{a.error}</div>}
      {a.body != null && (
        <button type="button" className="link-btn small" onClick={() => setOpen(!open)}>
          {open ? 'Hide details' : pending ? 'Details / edit' : 'Details'}
        </button>
      )}
      {open &&
        (pending ? (
          <>
            <textarea className="asst-json" rows={Math.min(14, text.split('\n').length + 1)} value={text} onChange={(e) => (setText(e.target.value), setBad(false))} spellCheck={false} />
            {bad && <div className="small" style={{ color: 'var(--bad)' }}>That is not valid JSON.</div>}
          </>
        ) : (
          <pre className="asst-json">{text}</pre>
        ))}
      {pending && (
        <div className="row" style={{ gap: 6 }}>
          <button className={`btn sm ${a.method === 'DELETE' ? 'danger' : 'primary'}`} disabled={busy} onClick={approve}>
            Approve
          </button>
          <button className="btn sm ghost" disabled={busy} onClick={onReject}>
            Reject
          </button>
        </div>
      )}
    </div>
  );
}

/* ─── Voice: dictation in, spoken replies out (Web Speech API, when the browser has it) ─── */
const SR: any = typeof window !== 'undefined' ? (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition : undefined;
const SYNTH: SpeechSynthesis | undefined = typeof window !== 'undefined' ? window.speechSynthesis : undefined;

// Spoken wake-word spellings per script, so the wake word is caught even when speech recognition
// returns a native script (e.g. Hindi returns "पार्थ", not "parth"). Keyed by the lower-cased wake word.
const WAKE_ALIASES: Record<string, string[]> = { parth: ['पार्थ', 'पारथ', 'पार्थ', 'parath', 'paarth', 'partha'] };

type AsstConfig = { name: string; wakeWord: string; voiceGender: 'male' | 'female'; lang: string; voiceMode: boolean; listenWindow: number; honorific: string };
const ASST_DEFAULTS: AsstConfig = { name: 'Parth', wakeWord: 'parth', voiceGender: 'female', lang: 'en-IN', voiceMode: true, listenWindow: 15, honorific: '' };
/** Prefix spoken text with the chosen honorific (Sir / Ma'am), so Parth addresses the person like a real assistant. */
const honorificPrefix = (text: string, hon: string) => {
  const t = text.trim();
  if (!hon || !t) return t;
  if (t.toLowerCase().startsWith(hon.toLowerCase())) return t;
  return `${hon}, ${t}`;
};

/** Name, wake word and voice for the assistant — editable by the person, kept per browser. */
function useAssistantConfig() {
  const [cfg, setCfg] = useState<AsstConfig>(() => {
    try {
      const raw = localStorage.getItem('asst-config');
      if (raw) return { ...ASST_DEFAULTS, ...(JSON.parse(raw) as Partial<AsstConfig>) };
    } catch { /* noop */ }
    return ASST_DEFAULTS;
  });
  const update = (patch: Partial<AsstConfig>) =>
    setCfg((c) => {
      const next = { ...c, ...patch };
      try { localStorage.setItem('asst-config', JSON.stringify(next)); } catch { /* noop */ }
      return next;
    });
  return { cfg, update };
}

/** Best-effort male/female voice pick from the browser's installed voices (prefers Indian English). */
function pickVoice(gender: 'male' | 'female', lang: string): SpeechSynthesisVoice | null {
  if (!SYNTH) return null;
  const voices = SYNTH.getVoices();
  if (!voices.length) return null;
  const base = (lang || 'en-IN').toLowerCase().split('-')[0] || 'en';
  const byLang = voices.filter((v) => (v.lang || '').toLowerCase().startsWith(base));
  const list = byLang.length ? byLang : voices.filter((v) => (v.lang || '').toLowerCase().startsWith('en'));
  const pool = list.length ? list : voices;
  const female = ['female', 'woman', 'zira', 'samantha', 'victoria', 'tessa', 'aria', 'jenny', 'neerja', 'heera', 'susan', 'swara', 'google uk english female', 'google us english'];
  const male = ['male', ' man', 'david', 'mark', 'daniel', 'alex', 'rishi', 'prabhat', 'madhur', 'ravi', 'google uk english male'];
  const hints = gender === 'male' ? male : female;
  const match = pool.find((v) => hints.some((h) => v.name.toLowerCase().includes(h.trim())));
  const indian = pool.find((v) => (v.lang || '').toLowerCase().endsWith('-in'));
  return match || indian || pool[0] || null;
}

/** Detect an Indian script in text so spoken replies use a matching voice (e.g. Hindi reply -> hi-IN). */
function scriptLang(text: string): string | null {
  if (/[\u0900-\u097F]/.test(text)) return 'hi-IN';
  if (/[\u0B80-\u0BFF]/.test(text)) return 'ta-IN';
  if (/[\u0C00-\u0C7F]/.test(text)) return 'te-IN';
  if (/[\u0C80-\u0CFF]/.test(text)) return 'kn-IN';
  if (/[\u0D00-\u0D7F]/.test(text)) return 'ml-IN';
  if (/[\u0980-\u09FF]/.test(text)) return 'bn-IN';
  if (/[\u0A80-\u0AFF]/.test(text)) return 'gu-IN';
  if (/[\u0A00-\u0A7F]/.test(text)) return 'pa-IN';
  if (/[\u0B00-\u0B7F]/.test(text)) return 'or-IN';
  return null;
}

/** On app load, ask for microphone access if the person hasn't already decided — so voice is ready.
 *  Audio output (spoken replies) needs no permission, so there is nothing to request for the speaker. */
async function ensureMicAccess() {
  try {
    const srOk = typeof window !== 'undefined' && ('SpeechRecognition' in window || 'webkitSpeechRecognition' in window);
    if (!srOk || !navigator.mediaDevices?.getUserMedia) { parthLog('mic:unsupported', { srOk, getUserMedia: !!navigator.mediaDevices?.getUserMedia }); return; }
    try {
      const st = await (navigator.permissions as { query?: (d: { name: PermissionName }) => Promise<PermissionStatus> } | undefined)?.query?.({ name: 'microphone' as PermissionName });
      if (st && (st.state === 'granted' || st.state === 'denied')) { parthLog('mic:already', { state: st.state }); return; } // already decided — don't nag
    } catch { /* Permissions API or the 'microphone' name is unsupported here */ }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    parthLog('mic:granted');
  } catch (e) { parthLog('mic:denied', { error: (e as Error)?.name || String(e) }); }
}

/** Small Levenshtein distance, so a wake word misheard by speech recognition (Parth -> part/path) still wakes it. */
function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur: number[] = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n]!;
}

// strip markdown/links so the reply is read aloud as plain speech
const plainForSpeech = (s: string) =>
  s
    .replace(/```[\s\S]*?```/g, ' code block ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Push-to-talk dictation. Appends what it hears to whatever is already typed. */
function useDictation(onText: (append: string) => void, lang: string) {
  const [listening, setListening] = useState(false);
  const recRef = useRef<any>(null);
  useEffect(() => () => { try { recRef.current?.stop(); } catch { /* noop */ } }, []);
  const toggle = () => {
    if (!SR) return;
    if (listening) { try { recRef.current?.stop(); } catch { /* noop */ } return; }
    const rec = new SR();
    rec.lang = (!lang || lang === 'auto') ? (navigator.language || 'en-IN') : lang;
    rec.interimResults = false;
    rec.continuous = false;
    rec.onresult = (e: any) => {
      const said = Array.from(e.results).map((r: any) => r[0].transcript).join(' ').trim();
      if (said) onText(said);
    };
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    recRef.current = rec;
    try { rec.start(); setListening(true); } catch { setListening(false); }
  };
  return { supported: !!SR, listening, toggle };
}

/** Voice note: record a clip and turn it into text with the configured speech-to-text model
 *  (server proxy with multi-key fallback). The transcript drops into the message box as a note. */
function useVoiceNote(onText: (t: string) => void, lang: string) {
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const recRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  useEffect(() => () => { try { recRef.current?.stop(); } catch { /* */ } streamRef.current?.getTracks().forEach((t) => t.stop()); }, []);
  const start = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mime = typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '';
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      chunksRef.current = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunksRef.current.push(e.data); };
      rec.onstop = async () => {
        streamRef.current?.getTracks().forEach((t) => t.stop());
        setRecording(false);
        const blob = new Blob(chunksRef.current, { type: rec.mimeType || 'audio/webm' });
        if (!blob.size) return;
        setBusy(true);
        try {
          let text = '';
          // 1) a local speech-to-text on this device (e.g. a Whisper server), if allowed
          const local = localFor('stt', 'openai');
          if (local) {
            try {
              const fd = new FormData();
              fd.append('file', blob, 'audio.webm');
              fd.append('model', local.model || 'whisper-1');
              const lr = await fetch(`${local.url.replace(/\/+$/, '')}/v1/audio/transcriptions`, { method: 'POST', body: fd });
              if (lr.ok) { const j = (await lr.json().catch(() => ({}))) as { text?: string }; text = (j.text || '').trim(); }
            } catch { /* fall through to the cloud model */ }
          }
          // 2) the configured cloud speech model (server proxy with key fallback)
          if (!text) { const r = await postAudio<{ text?: string }>(`/api/v1/assistant/voice/stt?lang=${encodeURIComponent(lang || 'en-IN')}`, blob); text = (r.text || '').trim(); }
          if (text) onText(text);
        } catch { /* no STT available */ } finally { setBusy(false); }
      };
      recRef.current = rec;
      rec.start();
      setRecording(true);
    } catch { setRecording(false); }
  };
  const toggle = () => { if (recording) { try { recRef.current?.stop(); } catch { /* */ } } else void start(); };
  return { supported: typeof MediaRecorder !== 'undefined', recording, busy, toggle };
}

/** Read assistant replies aloud when the viewer turns it on. The choice sticks per browser. */
function useSpeech(voiceGender: 'male' | 'female', voiceLang: string) {
  const [on, setOn] = useState(() => {
    try { return localStorage.getItem('asst-speak') === '1'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('asst-speak', on ? '1' : '0'); } catch { /* noop */ }
    if (!on) SYNTH?.cancel();
  }, [on]);
  useEffect(() => () => SYNTH?.cancel(), []);
  const [speaking, setSpeaking] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const stopAudio = () => { const a = audioRef.current; if (a) { try { a.pause(); } catch { /* */ } a.src = ''; audioRef.current = null; } };
  // browser Web Speech — the free fallback
  const speakBrowser = (text: string) => {
    parthLog('tts:source', { source: 'browser' });
    if (!SYNTH) { setSpeaking(false); return; }
    SYNTH.cancel();
    const u = new SpeechSynthesisUtterance(plainForSpeech(text).slice(0, 4000));
    const lang = scriptLang(text) || voiceLang || navigator.language || 'en-IN';
    u.lang = lang;
    const v = pickVoice(voiceGender, lang);
    if (v) u.voice = v;
    u.onstart = () => setSpeaking(true);
    u.onend = () => setSpeaking(false);
    u.onerror = () => setSpeaking(false);
    SYNTH.speak(u);
  };
  // try the configured SOTA voice model first (server proxy, with its own fallback across keys),
  // then fall back to the browser voice if none is set up or it fails
  const speak = (text: string) => {
    if (!on || !text.trim()) return;
    SYNTH?.cancel();
    stopAudio();
    const clean = plainForSpeech(text).slice(0, 4000);
    const lang = scriptLang(text) || voiceLang || navigator.language || 'en-IN';
    parthLog('tts:speak', { chars: clean.length, lang });
    setSpeaking(true);
    void (async () => {
      const playBlob = async (blob: Blob) => {
        const url = URL.createObjectURL(blob);
        const a = new Audio(url);
        audioRef.current = a;
        a.onended = () => { setSpeaking(false); URL.revokeObjectURL(url); if (audioRef.current === a) audioRef.current = null; };
        a.onerror = () => { URL.revokeObjectURL(url); if (audioRef.current === a) audioRef.current = null; speakBrowser(text); };
        await a.play();
      };
      // 1) a local text-to-speech on this device, if one is set up and allowed
      const local = localFor('tts', 'openai');
      if (local) {
        try {
          const lc = new AbortController();
          const lt = setTimeout(() => lc.abort(), 3500); // a local voice that doesn't answer fast must not hold up the reply
          const r = await fetch(`${local.url.replace(/\/+$/, '')}/v1/audio/speech`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: local.model || 'tts-1', voice: 'alloy', input: clean, response_format: 'mp3' }), signal: lc.signal }).finally(() => clearTimeout(lt));
          if (r.ok) { const b = await r.blob(); if (b.size) { parthLog('tts:source', { source: 'local' }); await playBlob(b); return; } }
        } catch { /* fall through to cloud, then browser */ }
      }
      // 2) the configured cloud voice model (server proxy, its own key fallback)
      try {
        const blob = await postBlob('/api/v1/assistant/voice/tts', { text: clean, lang });
        if (!blob || !blob.size) throw new Error('empty');
        parthLog('tts:source', { source: 'cloud' });
        await playBlob(blob);
      } catch {
        speakBrowser(text); // 3) free browser voice
      }
    })();
  };
  return { supported: !!SYNTH, on, setOn, speak, speaking, cancel: () => { stopAudio(); SYNTH?.cancel(); setSpeaking(false); } };
}

/** Hands-free voice loop: listen continuously, send each spoken command, pause while the
 *  assistant is thinking or speaking, then resume. Front-end only — it still routes through the
 *  normal assistant, so any change it proposes still waits for your approval. */
function useHandsFree(active: boolean, paused: boolean, onUtterance: (text: string) => void, lang: string, onPartial?: (text: string) => void) {
  const onUttRef = useRef(onUtterance);
  onUttRef.current = onUtterance;
  const onPartRef = useRef(onPartial);
  onPartRef.current = onPartial;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  // Barge-in / echo guard: when Parth is speaking or thinking, mute the mic indefinitely; once it
  // stops, keep muted for a short cooldown so the tail of its own voice coming back through the
  // speaker is discarded instead of being treated as a new command (prevents the self-talk loop).
  const muteUntilRef = useRef(0);
  useEffect(() => { muteUntilRef.current = paused ? Number.MAX_SAFE_INTEGER : Date.now() + 1500; }, [paused]);
  const [listening, setListening] = useState(false);
  useEffect(() => {
    if (!SR) parthLog('hf:no-recognition');
    if (!SR || !active) return;
    parthLog('hf:activate', { lang });
    let stopped = false;
    let running = false;
    let remake = false; // set when the recognizer must be rebuilt (aborted / network / stuck)
    let fails = 0; // consecutive sessions that ended with no final result
    let gotResult = false;
    let rec: any = null;
    const make = () => {
      rec = new SR();
      rec.lang = (!lang || lang === 'auto') ? (navigator.language || 'en-IN') : lang;
      rec.continuous = true;
      rec.interimResults = true;
      rec.onstart = () => { running = true; gotResult = false; setListening(true); parthLog('hf:listening'); };
      rec.onresult = (e: any) => {
        if (pausedRef.current || Date.now() < muteUntilRef.current) { parthLog(pausedRef.current ? 'hf:drop-busy' : 'hf:drop-echo'); return; }
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) {
            const t = String(r[0].transcript).trim();
            if (t) { gotResult = true; fails = 0; parthLog('hf:final', { text: t }); onUttRef.current(t); }
          } else interim += r[0].transcript;
        }
        if (interim.trim() && onPartRef.current) onPartRef.current(interim.trim());
      };
      rec.onend = () => { running = false; setListening(false); if (!gotResult) fails++; parthLog('hf:end', { fails }); };
      rec.onerror = (e: any) => {
        running = false;
        setListening(false);
        const err = (e && e.error) || String(e);
        parthLog('hf:error', { error: err });
        // 'aborted'/'network'/'service-not-allowed' leave the instance unusable — rebuild a fresh one
        if (err === 'aborted' || err === 'network' || err === 'service-not-allowed' || err === 'audio-capture') remake = true;
      };
      try { rec.start(); } catch (e) { parthLog('hf:start-throw', { error: String(e) }); remake = true; }
    };
    make();
    // Chrome stops continuous recognition (after a pause, TTS, or an error); keep it alive without
    // thrashing: rebuild a fresh recognizer when the old one is unusable or keeps ending without a
    // result, otherwise just restart. The 1.2s tick debounces so starts never abort each other.
    const wd = setInterval(() => {
      if (stopped) return;
      // While Parth is speaking or thinking (or in the echo cooldown right after), keep the mic OFF
      // so it can never capture its own voice: abort a running session — which discards whatever it
      // has buffered — and do not restart until the mute window has fully passed. This is what stops
      // the self-talk loop: muting results alone left Parth's voice buffered to finalise later.
      if (pausedRef.current || Date.now() < muteUntilRef.current) {
        if (running) { try { rec && rec.abort(); } catch { /* noop */ } remake = true; parthLog('hf:mute-abort'); }
        return;
      }
      if (running) return;
      if (remake || fails >= 3) {
        remake = false;
        fails = 0;
        try { rec && rec.abort(); } catch { /* noop */ }
        try { make(); parthLog('hf:watchdog-remake'); } catch { /* noop */ }
        return;
      }
      try { rec.start(); parthLog('hf:watchdog-restart'); } catch { try { make(); } catch { /* noop */ } }
    }, 1200);
    return () => { stopped = true; clearInterval(wd); setListening(false); try { rec && rec.stop(); } catch { /* noop */ } };
  }, [active, lang]);
  return { supported: !!SR, listening };
}

function AssistantSettings({ cfg, update, onClose }: { cfg: AsstConfig; update: (p: Partial<AsstConfig>) => void; onClose: () => void }) {
  const [name, setName] = useState(cfg.name);
  const [wake, setWake] = useState(cfg.wakeWord);
  const [gender, setGender] = useState<'male' | 'female'>(cfg.voiceGender);
  const [lang, setLang] = useState(cfg.lang);
  const [voiceMode, setVoiceMode] = useState(cfg.voiceMode);
  const [listenWindow, setListenWindow] = useState(cfg.listenWindow);
  const [honorific, setHonorific] = useState(cfg.honorific);
  const settingsToast = useToast();
  const save = () => {
    const n = name.trim() || 'Parth';
    update({ name: n, wakeWord: (wake.trim() || n).toLowerCase(), voiceGender: gender, lang, voiceMode, listenWindow: Math.max(3, Math.min(120, Number(listenWindow) || 15)), honorific });
    onClose();
  };
  const test = () => {
    if (!SYNTH) return;
    SYNTH.cancel();
    const u = new SpeechSynthesisUtterance(`Hello, I am ${name.trim() || 'Parth'}. How can I help?`);
    u.lang = lang || navigator.language || 'en-IN';
    const v = pickVoice(gender, lang);
    if (v) u.voice = v;
    SYNTH.speak(u);
  };
  return (
    <Modal title="Assistant voice settings" onClose={onClose} wide>
      <div className="stack" style={{ gap: 12, minWidth: 'min(460px, 88vw)' }}>
        <label className="stack" style={{ gap: 4 }}>
          <span className="small muted">Name</span>
          <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="Parth" style={{ width: '100%', boxSizing: 'border-box' }} />
        </label>
        <label className="stack" style={{ gap: 4 }}>
          <span className="small muted">Address you as — Parth uses this in its greeting and every reply</span>
          <select value={honorific} onChange={(e) => setHonorific(e.target.value)}>
            <option value="">No title (use my name)</option>
            <option value="Sir">Sir</option>
            <option value="Ma'am">Ma'am</option>
          </select>
        </label>
        <div className="stack" style={{ gap: 4, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
          <span className="small muted">Trouble with voice? Copy a diagnostics report (mic permission, recognition support, recent events) to share.</span>
          <div>
            <button type="button" className="btn ghost sm" onClick={async () => { try { await navigator.clipboard.writeText(await parthDiagnostics()); settingsToast('Voice diagnostics copied — paste it here for support'); } catch { settingsToast('Could not copy diagnostics', true); } }}>Copy voice diagnostics</button>
          </div>
        </div>
        <label className="stack" style={{ gap: 4 }}>
          <span className="small muted">Wake word — what you say to summon it (defaults to the name)</span>
          <input type="text" value={wake} onChange={(e) => setWake(e.target.value)} placeholder={name || 'parth'} style={{ width: '100%', boxSizing: 'border-box' }} />
        </label>
        <div className="stack" style={{ gap: 4 }}>
          <span className="small muted">Voice</span>
          <label className="row" style={{ gap: 8, cursor: 'pointer' }}><input type="radio" name="asst-voice" checked={gender === 'female'} onChange={() => setGender('female')} /> Female</label>
          <label className="row" style={{ gap: 8, cursor: 'pointer' }}><input type="radio" name="asst-voice" checked={gender === 'male'} onChange={() => setGender('male')} /> Male</label>
          <div className="small muted">Uses the voices your browser/device has installed, so the exact voice varies by device.</div>
        </div>
        <label className="stack" style={{ gap: 4 }}>
          <span className="small muted">Language it listens in — replies match the language you speak. Auto-detect uses your speech-to-text model (Settings → Voice models); the browser\u2019s built-in recognizer needs one fixed language.</span>
          <select value={lang} onChange={(e) => setLang(e.target.value)}>
            <option value="auto">Auto-detect (any language — needs a speech-to-text model)</option>
            <option value="en-IN">English / Hinglish (India)</option>
            <option value="hi-IN">Hindi (हिंदी)</option>
            <option value="mr-IN">Marathi (मराठी)</option>
            <option value="bn-IN">Bengali (বাংলা)</option>
            <option value="ta-IN">Tamil (தமிழ்)</option>
            <option value="te-IN">Telugu (తెలుగు)</option>
            <option value="gu-IN">Gujarati (ગુજરાતી)</option>
            <option value="kn-IN">Kannada (ಕನ್ನಡ)</option>
            <option value="ml-IN">Malayalam (മലയാളം)</option>
            <option value="pa-IN">Punjabi (ਪੰਜਾਬੀ)</option>
            <option value="or-IN">Odia (ଓଡ଼ିଆ)</option>
            <option value="en-US">English (US)</option>
          </select>
          <div className="small muted">Pick the language you'll mostly speak; Parth replies in whatever language you use, and speaks it back.</div>
        </label>
        <label className="row" style={{ gap: 8, alignItems: 'flex-start', cursor: 'pointer' }}>
          <input type="checkbox" checked={voiceMode} onChange={(e) => setVoiceMode(e.target.checked)} style={{ marginTop: 3 }} />
          <span style={{ flex: 1 }}>Always listen for the wake word, even when the assistant is closed (say "{name || 'Parth'}" anytime). Needs microphone permission.</span>
        </label>
        <label className="stack" style={{ gap: 4 }}>
          <span className="small muted">Keep listening after a reply (seconds)</span>
          <input type="number" min={3} max={120} value={listenWindow} onChange={(e) => setListenWindow(Number(e.target.value))} style={{ width: '120px', boxSizing: 'border-box' }} />
          <div className="small muted">How long Parth keeps listening for a follow-up before it stops. You can reply without saying the wake word again during this time.</div>
        </label>
        <div className="row" style={{ gap: 6 }}>
          <button type="button" className="btn primary sm" onClick={save}>Save</button>
          <button type="button" className="btn sm" onClick={test}>Test voice</button>
          <button type="button" className="btn ghost sm" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </Modal>
  );
}

/** One chat: messages, change cards, and the box to type in. */
export function AssistantChat({ threadId, onThread, compact, autoVoice, initialCommand, onCommandSent }: { threadId: string | null; onThread: (id: string | null) => void; compact?: boolean; autoVoice?: boolean; initialCommand?: string | null; onCommandSent?: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { me } = useAuth();
  const loc = useLocation();
  const nav = useNavigate();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [pendingText, setPendingText] = useState<string | null>(null);
  const [ocrBusy, setOcrBusy] = useState(false);
  const ocrRef = useRef<HTMLInputElement>(null);
  const hasLocalImg = typeof window !== 'undefined' && !!(localFor('ocr') || localFor('vision'));
  const runLocalImage = async (file: File) => {
    const ep = localFor('ocr') || localFor('vision');
    if (!ep) { toast('Connect a local OCR or vision tool in Settings → Voice models first', true); return; }
    setOcrBusy(true);
    try {
      const out = await localVisionText(ep, file, 'Extract all text from this image verbatim, preserving line breaks. Output only the text.');
      if (out.trim()) setText((t) => (t ? `${t}\n${out.trim()}` : out.trim()));
      else toast('No text found in the image', true);
    } catch (e) {
      toast((e as Error).message || 'Local OCR failed', true);
    } finally {
      setOcrBusy(false);
    }
  };
  const [files, setFiles] = useState<{ id: string; name: string }[]>([]);
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const attach = async (list: FileList | null) => {
    if (!list?.length) return;
    setUploading(true);
    try {
      for (const f of Array.from(list)) {
        if (f.size > 25 * 1024 * 1024) {
          toast(`${f.name} is over 25 MB`, true);
          continue;
        }
        const r = await upload<{ id: string; name: string }>(`/api/v1/sdlc/studio/files?name=${encodeURIComponent(f.name)}`, f);
        setFiles((x) => [...x, { id: r.id, name: r.name }]);
      }
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };
  const { cfg, update: updateCfg } = useAssistantConfig();
  const dictation = useDictation((said) => setText((t) => (t ? `${t} ${said}` : said)), cfg.lang);
  const voiceNote = useVoiceNote((said) => setText((t) => (t ? `${t} ${said}` : said)), cfg.lang);
  const speech = useSpeech(cfg.voiceGender, cfg.lang);
  const [hands, setHands] = useState(false);
  const [heard, setHeard] = useState('');
  const handsAckRef = useRef(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const spokenRef = useRef<string | null>(null);
  const navedRef = useRef<string | null>(null);
  const { data, isLoading } = useQuery({ queryKey: ['assistant', threadId], queryFn: () => get<Thread>(`/api/v1/assistant/threads/${threadId}`), enabled: !!threadId });
  const set = (t: Thread) => qc.setQueryData(['assistant', t.thread.id], t);
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [data, pendingText, busy]);
  // read the newest assistant reply aloud, once, when speak-aloud is on
  useEffect(() => {
    if (!speech.on || busy) return;
    const last = [...(data?.messages ?? [])].reverse().find((m) => m.role === 'assistant' && !m.data?.error);
    if (last && last.id !== spokenRef.current) {
      spokenRef.current = last.id;
      speech.speak(String(last.content));
    }
  }, [data, busy, speech.on]);
  // in hands-free, follow the assistant to the page it is working on, so you watch it on screen
  useEffect(() => {
    if (!hands) return;
    const last = [...(data?.messages ?? [])].reverse().find((m) => m.role === 'assistant' && (m.data as Json | undefined)?.goto);
    if (last && last.id !== navedRef.current) {
      navedRef.current = last.id;
      const to = String((last.data as Json).goto);
      if (to.startsWith('/') && to !== `${loc.pathname}${loc.search}`) nav(to);
    }
  }, [data, hands]);

  const openResult = async (url: string) => {
    let open = url;
    if (url.startsWith('data:')) { try { open = URL.createObjectURL(await (await fetch(url)).blob()); } catch { /* keep data url */ } }
    window.open(open, '_blank', 'noopener');
  };
  // /ask, /image, /video → run on the device's local AI tools (not the server)
  const runLocalCommand = async (kind: string, prompt: string) => {
    setBusy(true);
    try {
      if (kind === 'ask') {
        const ep = localFor('llm');
        if (!ep) { toast('No local LLM connected — add one in Settings → Voice models', true); return; }
        const out = await localChat(ep, [{ role: 'user', content: prompt }]);
        if (out.trim()) setText(out.trim()); else toast('No answer from the local model', true);
      } else {
        const ep = localFor(kind === 'video' ? 'video' : 'image');
        if (!ep) { toast(`No local ${kind} generator connected — add one in Settings → Voice models`, true); return; }
        const url = kind === 'video' ? await localVideo(ep, prompt) : await localImage(ep, prompt);
        await openResult(url);
        toast(`Generated — opened in a new tab`);
      }
    } catch (e) {
      toast((e as Error).message || 'Local tool failed', true);
    } finally {
      setBusy(false);
    }
  };
  const send = async (msg: string) => {
    const m = msg.trim();
    if (!m || busy) return;
    const cmd = /^\/(ask|image|video)\s+([\s\S]+)/i.exec(m);
    if (cmd) { setText(''); await runLocalCommand(cmd[1]!.toLowerCase(), cmd[2]!.trim()); return; }
    setBusy(true);
    setPendingText(m);
    setText('');
    const sent = files;
    setFiles([]);
    try {
      const t = await post<Thread>('/api/v1/assistant/chat', { threadId, message: m, page: `${loc.pathname}${loc.search}`, ...(sent.length ? { attachments: sent } : {}) });
      set(t);
      if (t.thread.id !== threadId) onThread(t.thread.id);
      qc.invalidateQueries({ queryKey: ['assistant-threads'] });
    } catch (e) {
      toast((e as Error).message, true);
      setText(m);
      setFiles(sent);
    } finally {
      setBusy(false);
      setPendingText(null);
    }
  };
  useEffect(() => { if (hands) speech.setOn(true); }, [hands]);
  const decide = async (a: Json, ok: boolean, body?: unknown) => {
    setBusy(true);
    try {
      const r = await post<Json>(`/api/v1/assistant/actions/${a.id}/${ok ? 'approve' : 'reject'}`, ok && body !== undefined ? { body } : {});
      if (ok && r.status === 'failed') toast(`Didn't work: ${r.error ?? 'error'}`, true);
      // refresh what the change touched, then let the assistant carry on once nothing is waiting
      qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'assistant' });
      const t = await get<Thread>(`/api/v1/assistant/threads/${threadId}`);
      set(t);
      if (!t.actions.some((x) => x.status === 'proposed')) {
        const n = await post<Thread>(`/api/v1/assistant/threads/${threadId}/continue`, { page: `${loc.pathname}${loc.search}` });
        set(n);
      }
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  const approveAll = async (list: Json[]) => {
    for (const a of list.slice(0, -1)) {
      try {
        await post(`/api/v1/assistant/actions/${a.id}/approve`, {});
      } catch (e) {
        toast((e as Error).message, true);
      }
    }
    await decide(list[list.length - 1]!, true);
  };

  // in hands-free, a spoken "yes/approve" or "no/reject" answers a pending change; anything else is a new instruction
  const onVoice = (said: string) => {
    const t = said.toLowerCase().trim();
    const pend = (data?.actions ?? []).filter((a: Json) => a.status === 'proposed');
    if (pend.length) {
      if (/\b(yes|yeah|yep|approve|do it|go ahead|confirm|okay|ok|proceed|sure)\b/.test(t)) {
        void approveAll(pend);
        return;
      }
      if (/\b(no|nope|cancel|reject|stop|skip|do not|don't)\b/.test(t)) {
        pend.forEach((a) => void decide(a, false));
        return;
      }
    }
    // require the wake word to address it, so it ignores ambient speech (tolerant of mishearings)
    const wakeRaw = cfg.wakeWord.trim().toLowerCase();
    const strip = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''); // keep letters of ANY script, not only a-z
    const wake = strip(wakeRaw);
    if (wake) {
      const isLatin = /^[a-z0-9]+$/.test(wake);
      const aliases = [wake, ...((WAKE_ALIASES[wakeRaw] ?? []).map(strip))].filter(Boolean);
      const raw = said.trim().split(/\s+/);
      const norm = raw.map(strip);
      const idx = norm.findIndex((w) => w && (aliases.includes(w) || (isLatin && wake.length >= 4 && editDistance(w, wake) <= 1)));
      if (idx === -1) return;
      const cmd = raw.slice(idx + 1).join(' ').replace(/^[\s,.:!?-]+/, '').trim();
      if (!cmd) {
        const h = new Date().getHours();
        const part = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
        const name = me?.user.fullName?.trim().split(/\s+/)[0] || '';
        speech.speak(cfg.honorific ? `${part}, ${cfg.honorific}. How can I help you?` : name ? `${part}, ${name}. How can I help?` : `${part}. How can I help you?`);
        return;
      }
      setHeard(''); void send(cmd);
      return;
    }
    setHeard(''); void send(said);
  };
  const hf = useHandsFree(hands, busy || speech.speaking, onVoice, cfg.lang, (t) => setHeard(t));
  useEffect(() => { if (autoVoice) setHands(true); }, [autoVoice]);
  // speak a short acknowledgement the first time hands-free is switched on, so it feels like a person picking up
  useEffect(() => {
    if (!hands) { handsAckRef.current = false; setHeard(''); return; }
    if (handsAckRef.current || autoVoice) return; // autoVoice path already greets on open
    handsAckRef.current = true;
    parthLog('ui:hands-on');
    speech.speak(cfg.honorific ? `I'm listening, ${cfg.honorific}.` : "I'm listening.");
  }, [hands]);
  // single source of truth for what Parth is doing right now — drives the on-screen presence bar and the tracer
  const phase: 'speaking' | 'working' | 'listening' | 'ready' | 'idle' =
    speech.speaking ? 'speaking' : busy ? 'working' : (hands && hf.listening) ? 'listening' : hands ? 'ready' : 'idle';
  const lastPhaseRef = useRef('');
  useEffect(() => { if (phase !== lastPhaseRef.current) { lastPhaseRef.current = phase; parthLog('ui:phase', { phase }); } }, [phase]);
  const hon = cfg.honorific ? `, ${cfg.honorific}` : '';
  const presence =
    phase === 'speaking' ? { cls: 'speaking', icon: '💬', text: `Speaking${hon}…` }
    : phase === 'working' ? { cls: 'working', icon: '💭', text: `Working on it${hon}…` }
    : phase === 'listening' ? { cls: 'listening', icon: '🎙️', text: heard ? `"${heard}"` : `I'm listening${hon}…` }
    : phase === 'ready' ? { cls: 'ready', icon: '🎧', text: `Ready when you are${hon} — just say "${cfg.name}"` }
    : null;
  const cmdSentRef = useRef<string | null>(null);
  useEffect(() => {
    if (initialCommand && initialCommand.trim() && cmdSentRef.current !== initialCommand) {
      cmdSentRef.current = initialCommand;
      void send(initialCommand);
      onCommandSent?.();
    }
  }, [initialCommand]);

  const messages = (data?.messages ?? []).filter((m) => m.role !== 'tool');
  const byMsg = new Map<string, Json[]>();
  for (const a of data?.actions ?? []) byMsg.set(a.message_id, [...(byMsg.get(a.message_id) ?? []), a]);
  const empty = !threadId && !pendingText;
  return (
    <div className={`asst-chat ${compact ? 'compact' : ''}`}>
      <div className="asst-scroll">
        {empty && (
          <div className="asst-empty">
            <div className="asst-hello">✦</div>
            <b>Ask about anything in your workspace, or ask me to do it.</b>
            <p className="muted small">I read what you can read. Anything I change — tasks, sprints, milestones, leads, invoices — waits for your approval and runs as you.</p>
            <div className="asst-suggest">
              {SUGGESTIONS.map((s) => (
                <button key={s} className="chip" onClick={() => send(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {threadId && isLoading && <Spinner />}
        {messages.map((m) => {
          const acts = byMsg.get(m.id) ?? [];
          const waiting = acts.filter((a) => a.status === 'proposed');
          return (
            <div key={m.id} className={`asst-msg ${m.role}`}>
              {m.role === 'user' ? (
                <div className="asst-bubble">
                  {String(m.content).split('\n\n[Attached files')[0]}
                  {(m.data?.attachments as Json[] | undefined)?.length ? (
                    <div className="row" style={{ gap: 4, flexWrap: 'wrap', marginTop: 6 }}>
                      {(m.data.attachments as Json[]).map((a) => (
                        <span key={a.id} className="chip">
                          📎 {a.name}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="asst-answer">
                  <Steps steps={m.data?.steps} />
                  <div className={m.data?.error ? 'notice small' : 'asst-md'}>
                    <Markdown source={m.content} />
                  </div>
                  {(m.data?.links as Json[] | undefined)?.length ? (
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      {(m.data.links as Json[]).map((l) => (
                        <Link key={l.to} className="btn sm ghost" to={l.to}>
                          {l.label} →
                        </Link>
                      ))}
                    </div>
                  ) : null}
                  {acts.map((a) => (
                    <ActionCard key={a.id} a={a} busy={busy} onApprove={(b) => decide(a, true, b)} onReject={() => decide(a, false)} />
                  ))}
                  {waiting.length > 1 && (
                    <button className="btn sm primary" disabled={busy} onClick={() => approveAll(waiting)} style={{ alignSelf: 'flex-start' }}>
                      Approve all {waiting.length}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {pendingText && (
          <div className="asst-msg user">
            <div className="asst-bubble">{pendingText}</div>
          </div>
        )}
        {busy && (
          <div className="asst-msg assistant">
            <div className="asst-answer muted small">
              <span className="asst-dots">Working on it</span>
            </div>
          </div>
        )}
        <div ref={end} />
      </div>
      {files.length > 0 && (
        <div className="row" style={{ gap: 4, flexWrap: 'wrap', padding: '6px 12px 0' }}>
          {files.map((f) => (
            <span key={f.id} className="chip">
              📎 {f.name}
              <button type="button" className="btn ghost sm" style={{ height: 18, padding: '0 4px' }} aria-label={`Remove ${f.name}`} onClick={() => setFiles((x) => x.filter((y) => y.id !== f.id))}>
                ✕
              </button>
            </span>
          ))}
        </div>
      )}
      {presence && (
        <div className={`asst-presence ${presence.cls}`} role="status" aria-live="polite">
          <span className="asst-presence-dot" aria-hidden="true" />
          <span className="asst-presence-icon" aria-hidden="true">{presence.icon}</span>
          <span className="asst-presence-text">{presence.text}</span>
        </div>
      )}
      <form
        className="asst-input"
        onSubmit={(e) => {
          e.preventDefault();
          void send(text);
        }}
      >
        <textarea
          rows={compact ? 2 : 3}
          value={text}
          placeholder="Ask, or tell me what to do…  (Enter to send, Shift+Enter for a new line)"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send(text);
            }
          }}
          aria-label="Message to the assistant"
        />
        <div className="asst-tools">
        <input ref={fileRef} type="file" multiple hidden onChange={(e) => attach(e.target.files)} />
        <button type="button" className="btn ghost" disabled={busy || uploading} onClick={() => fileRef.current?.click()} title="Attach documents or pictures (a BRD, notes, sketches, screenshots)" aria-label="Attach files">
          {uploading ? '…' : '📎'}
        </button>
        {dictation.supported && (
          <button type="button" className={`btn ghost ${dictation.listening ? 'rec' : ''}`} disabled={busy} onClick={dictation.toggle} title={dictation.listening ? 'Listening… tap to stop' : 'Speak your message'} aria-label="Dictate message" aria-pressed={dictation.listening}>
            {dictation.listening ? '🔴' : '🎤'}
          </button>
        )}
        {voiceNote.supported && (
          <button type="button" className={`btn ghost ${voiceNote.recording ? 'rec' : ''}`} disabled={busy || voiceNote.busy} onClick={voiceNote.toggle} title={voiceNote.recording ? 'Recording a voice note — tap to stop and transcribe' : 'Voice note → text (uses your configured speech-to-text model)'} aria-label="Voice note to text" aria-pressed={voiceNote.recording}>
            {voiceNote.busy ? '…' : voiceNote.recording ? '⏺' : '🗒️'}
          </button>
        )}
        {hasLocalImg && (
          <>
            <input ref={ocrRef} type="file" accept="image/*" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void runLocalImage(f); if (ocrRef.current) ocrRef.current.value = ''; }} />
            <button type="button" className="btn ghost" disabled={busy || ocrBusy} onClick={() => ocrRef.current?.click()} title="Read text from an image with your local OCR / vision model" aria-label="Image to text (local)">
              {ocrBusy ? '…' : '🔍'}
            </button>
          </>
        )}
        {speech.supported && (
          <button type="button" className={`btn ghost ${speech.on ? 'on' : ''}`} onClick={() => speech.setOn((v) => !v)} title={speech.on ? 'Reading replies aloud — tap to mute' : 'Read replies aloud'} aria-label="Read replies aloud" aria-pressed={speech.on}>
            {speech.on ? '🔊' : '🔈'}
          </button>
        )}
        {dictation.supported && speech.supported && (
          <button type="button" className={`btn ghost ${hands ? 'on' : ''}`} onClick={() => setHands((v) => !v)} title={hands ? `${cfg.name} is listening — say "${cfg.name}, …". Tap to stop.` : `Hands-free voice: talk to ${cfg.name} and it replies aloud`} aria-label="Hands-free voice" aria-pressed={hands}>
            🎧
          </button>
        )}
        {speech.supported && (
          <button type="button" className="btn ghost" onClick={() => setSettingsOpen(true)} title="Voice settings — name, wake word, voice" aria-label="Voice settings">
            ⚙
          </button>
        )}
        {settingsOpen && <AssistantSettings cfg={cfg} update={updateCfg} onClose={() => setSettingsOpen(false)} />}
        <button className="btn primary" disabled={busy || uploading || !text.trim()} style={{ marginLeft: 'auto' }}>
          Send
        </button>
        </div>
      </form>
    </div>
  );
}

function ThreadList({ current, onPick }: { current: string | null; onPick: (id: string | null) => void }) {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ['assistant-threads'], queryFn: () => get<{ items: Json[] }>('/api/v1/assistant/threads') });
  return (
    <div className="asst-threads">
      <button className="btn sm primary" onClick={() => onPick(null)}>
        + New chat
      </button>
      {(data?.items ?? []).map((t) => (
        <div key={t.id} className={`asst-thread ${t.id === current ? 'on' : ''}`}>
          <button className="link-btn" onClick={() => onPick(t.id)} title={t.title}>
            {t.title}
            <span className="muted small"> · {relative(t.updated_at)}</span>
          </button>
          <button
            className="icon-btn"
            aria-label="Delete chat"
            onClick={async () => {
              await del(`/api/v1/assistant/threads/${t.id}`);
              if (t.id === current) onPick(null);
              qc.invalidateQueries({ queryKey: ['assistant-threads'] });
            }}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}

const LAST = 'asst:last';
const remembered = () => {
  try {
    return localStorage.getItem(LAST);
  } catch {
    return null;
  }
};
const remember = (id: string | null) => {
  try {
    if (id) localStorage.setItem(LAST, id);
    else localStorage.removeItem(LAST);
  } catch {
    /* private mode */
  }
};

/** The ✦ button and side panel, on every page. Ctrl/⌘ + J opens it. */
export function AssistantLauncher() {
  const [open, setOpen] = useState(false);
  const [thread, setThread] = useState<string | null>(remembered);
  const [history, setHistory] = useState(false);
  const loc = useLocation();
  const nav = useNavigate();
  const { cfg } = useAssistantConfig();
  const { me } = useAuth();
  const speech = useSpeech(cfg.voiceGender, cfg.lang);
  const [active, setActive] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [heard, setHeard] = useState('');
  const vThread = useRef<string | null>(thread);
  const pending = useRef<Json[]>([]);
  useEffect(() => { if (cfg.voiceMode) speech.setOn(true); }, [cfg.voiceMode]);
  const greet = () => {
    const h = new Date().getHours();
    const part = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
    const name = me?.user.fullName?.trim().split(/\s+/)[0] || '';
    speech.speak(cfg.honorific ? `${part}, ${cfg.honorific}. How can I help you?` : name ? `${part}, ${name}. How can I help?` : `${part}. How can I help you?`);
  };
  const runCommand = async (cmd: string) => {
    setHeard('');
    setThinking(true);
    parthLog('cmd:start', { cmd });
    try {
      const t = await post<Thread>('/api/v1/assistant/chat', { threadId: vThread.current, message: cmd, page: `${loc.pathname}${loc.search}` });
      vThread.current = t.thread.id;
      setThread(t.thread.id);
      remember(t.thread.id);
      pending.current = (t.actions || []).filter((a) => a.status === 'proposed');
      // speak the real last assistant message (including a server-side error, so problems surface
      // instead of a misleading "Done"); follow any navigation the assistant asked for
      const asst = (t.messages || []).filter((m) => m.role === 'assistant');
      const last = asst[asst.length - 1];
      const reply = last?.content ? String(last.content) : "I didn't get a response — please try again.";
      const goto = (last?.data as { goto?: string } | undefined)?.goto;
      if (goto && typeof goto === 'string' && goto.startsWith('/') && !goto.startsWith('//')) nav(goto);
      parthLog('cmd:reply', { len: reply.length });
      speech.speak(honorificPrefix(reply, cfg.honorific));
    } catch (e) {
      parthLog('cmd:error', { error: (e as Error)?.message || String(e) });
      speech.speak('Sorry, something went wrong.');
    } finally {
      setThinking(false);
    }
  };
  // one continuous recognizer: wake word when idle, free conversation while the window is active
  const onUtterance = (said: string) => {
    const t = said.toLowerCase().trim();
    parthLog('utterance', { said, active });
    if (active) {
      if (/\b(stop|bye|goodbye|exit|cancel|that'?s all|thanks|thank you|bas|band karo|ruk jao|chup)\b/.test(t) && t.split(/\s+/).length <= 4) {
        setActive(false);
        pending.current = [];
        speech.cancel();
        return;
      }
      if (pending.current.length) {
        if (/\b(yes|yeah|yep|approve|do it|go ahead|confirm|okay|ok|proceed|sure|haan|haanji|kar do)\b/.test(t)) {
          const acts = pending.current;
          pending.current = [];
          void (async () => { for (const a of acts) { try { await post(`/api/v1/assistant/actions/${a.id}/approve`, {}); } catch { /* */ } } speech.speak('Done.'); })();
          return;
        }
        if (/\b(no|nope|cancel|reject|don'?t|do not|nahi|mat karo)\b/.test(t)) {
          const acts = pending.current;
          pending.current = [];
          void (async () => { for (const a of acts) { try { await post(`/api/v1/assistant/actions/${a.id}/reject`, {}); } catch { /* */ } } speech.speak('Okay, cancelled.'); })();
          return;
        }
      }
      parthLog('route:command', { said });
      void runCommand(said);
      return;
    }
    const wake = cfg.wakeWord.trim().toLowerCase().replace(/[^a-z0-9]/gi, '');
    if (!wake) return;
    const raw = said.trim().split(/\s+/);
    const norm = raw.map((w) => w.toLowerCase().replace(/[^a-z0-9]/gi, ''));
    const idx = norm.findIndex((w) => w && (w === wake || (wake.length >= 4 && editDistance(w, wake) <= 1)));
    parthLog('wake', { matched: idx !== -1, heard: said, wake });
    if (idx === -1) return;
    const cmd = raw.slice(idx + 1).join(' ').replace(/^[\s,.:!?-]+/, '').trim();
    setActive(true);
    if (cmd) void runCommand(cmd);
    else greet();
  };
  useHandsFree(cfg.voiceMode && !open && !loc.pathname.startsWith('/assistant'), speech.speaking || thinking, onUtterance, cfg.lang, (txt) => setHeard(txt));
  // conversation window: after a reply, keep listening for the configured seconds, then close
  useEffect(() => {
    if (!active || speech.speaking || thinking) return;
    const secs = Math.max(3, cfg.listenWindow || 15);
    const id = setTimeout(() => { setActive(false); setHeard(''); pending.current = []; }, secs * 1000);
    return () => clearTimeout(id);
  }, [active, speech.speaking, thinking, cfg.listenWindow]);
  useEffect(() => {
    // try on load, and again on the first interaction (Chrome often needs a user gesture to prompt)
    void ensureMicAccess();
    const trigger = () => {
      window.removeEventListener('pointerdown', trigger);
      window.removeEventListener('keydown', trigger);
      void ensureMicAccess();
    };
    window.addEventListener('pointerdown', trigger, { once: true });
    window.addEventListener('keydown', trigger, { once: true });
    return () => {
      window.removeEventListener('pointerdown', trigger);
      window.removeEventListener('keydown', trigger);
    };
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        setOpen((o) => !o);
      }
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const pick = (id: string | null) => {
    setThread(id);
    remember(id);
    setHistory(false);
  };
  if (loc.pathname.startsWith('/assistant')) return null;
  return (
    <>
      {active && (
        <div className="voice-overlay" role="dialog" aria-label="Voice assistant" onClick={() => { setActive(false); setHeard(''); pending.current = []; speech.cancel(); }}>
          <div className={`voice-orb ${thinking ? 'thinking' : speech.speaking ? 'speaking' : 'listening'}`}>
            <img src="/logo-mark.png" alt="" draggable={false} />
          </div>
          <div className="voice-status">{thinking ? 'Thinking…' : speech.speaking ? 'Speaking…' : heard ? `“${heard}”` : `Listening… ask ${cfg.name} anything`}</div>
          <div className="voice-hint">Tap anywhere to close</div>
        </div>
      )}
      {!open && (
        <button className="asst-fab" onClick={() => setOpen(true)} title="Assistant (Ctrl+J)" aria-label="Open the assistant">
          ✦
        </button>
      )}
      {open && (
        <aside className="asst-drawer" aria-label="Assistant">
          <div className="asst-head">
            <b>✦ Assistant</b>
            <div className="row" style={{ gap: 4 }}>
              <button className="btn sm ghost" onClick={() => pick(null)}>
                New
              </button>
              <button className="btn sm ghost" onClick={() => setHistory(!history)}>
                Chats
              </button>
              <button className="btn sm ghost" onClick={() => (setOpen(false), nav(thread ? `/assistant?t=${thread}` : '/assistant'))} title="Open full page">
                ⤢
              </button>
              <button className="icon-btn" onClick={() => setOpen(false)} aria-label="Close">
                ✕
              </button>
            </div>
          </div>
          {history ? <ThreadList current={thread} onPick={pick} /> : <AssistantChat threadId={thread} onThread={pick} compact />}
        </aside>
      )}
    </>
  );
}

export function AssistantPage() {
  const loc = useLocation();
  const nav = useNavigate();
  const thread = new URLSearchParams(loc.search).get('t');
  const pick = (id: string | null) => {
    remember(id);
    nav(id ? `/assistant?t=${id}` : '/assistant', { replace: true });
  };
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Assistant</h1>
          <p>Ask about anything in your workspace, or ask it to do the work. Changes wait for your approval and run as you.</p>
        </div>
      </div>
      <div className="asst-page">
        <ThreadList current={thread} onPick={pick} />
        <section className="panel" style={{ minWidth: 0 }}>
          <AssistantChat key={thread ?? 'new'} threadId={thread} onThread={pick} />
        </section>
      </div>
    </>
  );
}
