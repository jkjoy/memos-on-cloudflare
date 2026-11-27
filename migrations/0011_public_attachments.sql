CREATE TABLE public_attachment (
  attachment_id INTEGER PRIMARY KEY REFERENCES attachment(id),
  object_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('publishing', 'ready', 'revoking'))
);

CREATE VIEW public_attachment_instance_access AS
SELECT CASE WHEN EXISTS (SELECT 1 FROM system_setting WHERE name IN ('instance/settings/ACCESS', 'ACCESS'))
  THEN COALESCE((
    SELECT CASE
      WHEN NOT json_valid(value) THEN 1
      WHEN json_type(value) = 'null' THEN 1
      WHEN json_type(value, '$.accessMode') IN ('integer', 'real', 'text')
        THEN json_extract(value, '$.accessMode') IN (1, 'INSTANCE_ACCESS_MODE_PRIVATE')
      ELSE 0
    END
    FROM system_setting WHERE name IN ('instance/settings/ACCESS', 'ACCESS')
    ORDER BY name = 'instance/settings/ACCESS' DESC LIMIT 1
  ), 0)
  ELSE COALESCE((
    SELECT CASE
      WHEN NOT json_valid(value) THEN 1
      WHEN json_type(value) = 'null' THEN 1
      ELSE CASE json_type(value, '$.disallowPublicAccess')
        WHEN 'true' THEN 1
        WHEN 'array' THEN 1
        WHEN 'object' THEN 1
        WHEN 'text' THEN json_extract(value, '$.disallowPublicAccess') != ''
        WHEN 'integer' THEN json_extract(value, '$.disallowPublicAccess') != 0
        WHEN 'real' THEN json_extract(value, '$.disallowPublicAccess') != 0
        ELSE 0
      END
    END
    FROM system_setting WHERE name IN ('instance/settings/GENERAL', 'GENERAL')
    ORDER BY name = 'instance/settings/GENERAL' DESC LIMIT 1
  ), 0)
END AS private;

CREATE TRIGGER public_attachment_memo_update BEFORE UPDATE OF visibility, row_status ON memo
WHEN (NEW.visibility != 'PUBLIC' OR NEW.row_status != 'NORMAL')
  AND EXISTS (SELECT 1 FROM attachment JOIN public_attachment ON attachment.id = public_attachment.attachment_id WHERE attachment.memo_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'Public attachment revocation required');
END;

CREATE TRIGGER public_attachment_memo_delete BEFORE DELETE ON memo
WHEN EXISTS (SELECT 1 FROM attachment JOIN public_attachment ON attachment.id = public_attachment.attachment_id WHERE attachment.memo_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'Public attachment revocation required');
END;

CREATE TRIGGER public_attachment_change BEFORE UPDATE OF memo_id, reference, type, storage_type ON attachment
WHEN (NEW.memo_id IS NOT OLD.memo_id OR NEW.reference IS NOT OLD.reference
      OR NEW.type IS NOT OLD.type OR NEW.storage_type IS NOT OLD.storage_type)
  AND EXISTS (SELECT 1 FROM public_attachment WHERE attachment_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'Public attachment revocation required');
END;

CREATE TRIGGER public_attachment_delete BEFORE DELETE ON attachment
WHEN EXISTS (SELECT 1 FROM public_attachment WHERE attachment_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'Public attachment revocation required');
END;

CREATE TRIGGER public_attachment_settings_insert AFTER INSERT ON system_setting
WHEN NEW.name IN ('instance/settings/ACCESS', 'ACCESS', 'instance/settings/GENERAL', 'GENERAL')
  AND (SELECT private FROM public_attachment_instance_access)
  AND EXISTS (SELECT 1 FROM public_attachment)
BEGIN
  SELECT RAISE(ABORT, 'Public attachment revocation required');
END;

CREATE TRIGGER public_attachment_settings_update AFTER UPDATE OF name, value ON system_setting
WHEN (NEW.name IN ('instance/settings/ACCESS', 'ACCESS', 'instance/settings/GENERAL', 'GENERAL')
      OR OLD.name IN ('instance/settings/ACCESS', 'ACCESS', 'instance/settings/GENERAL', 'GENERAL'))
  AND (SELECT private FROM public_attachment_instance_access)
  AND EXISTS (SELECT 1 FROM public_attachment)
BEGIN
  SELECT RAISE(ABORT, 'Public attachment revocation required');
END;

CREATE TRIGGER public_attachment_settings_delete AFTER DELETE ON system_setting
WHEN OLD.name IN ('instance/settings/ACCESS', 'ACCESS', 'instance/settings/GENERAL', 'GENERAL')
  AND (SELECT private FROM public_attachment_instance_access)
  AND EXISTS (SELECT 1 FROM public_attachment)
BEGIN
  SELECT RAISE(ABORT, 'Public attachment revocation required');
END;
