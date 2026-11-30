-- Tag read hashes issued by earlier previews while preserving their underlying digest.
UPDATE device_keys SET key_hash = 'read:' || key_hash
WHERE scope = 'read' AND key_hash ~ '^[0-9a-f]{64}$';

ALTER TABLE device_keys ADD CONSTRAINT device_keys_read_hash_tag
  CHECK (scope <> 'read' OR key_hash ~ '^read:[0-9a-f]{64}$');
