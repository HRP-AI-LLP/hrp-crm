-- Let WhatsApp project chats be indexed into the knowledge base alongside calls and documents.
alter table project_knowledge drop constraint project_knowledge_kind_check;
alter table project_knowledge add constraint project_knowledge_kind_check check (kind in ('call', 'document', 'artifact', 'overview', 'whatsapp'));
