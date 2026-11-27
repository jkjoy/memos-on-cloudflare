-- The triggers persist content revision notifications across Worker isolates.
CREATE TABLE sse_revision (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  memo INTEGER NOT NULL DEFAULT 0,
  space INTEGER NOT NULL DEFAULT 0
);

INSERT INTO sse_revision (id) VALUES (1);

CREATE TRIGGER sse_memo_insert AFTER INSERT ON memo BEGIN
  UPDATE sse_revision SET memo = memo + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_memo_update AFTER UPDATE ON memo BEGIN
  UPDATE sse_revision SET memo = memo + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_memo_delete AFTER DELETE ON memo BEGIN
  UPDATE sse_revision SET memo = memo + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_memo_relation_insert AFTER INSERT ON memo_relation BEGIN
  UPDATE sse_revision SET memo = memo + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_memo_relation_update AFTER UPDATE ON memo_relation BEGIN
  UPDATE sse_revision SET memo = memo + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_memo_relation_delete AFTER DELETE ON memo_relation BEGIN
  UPDATE sse_revision SET memo = memo + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_attachment_insert AFTER INSERT ON attachment BEGIN
  UPDATE sse_revision SET memo = memo + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_attachment_update AFTER UPDATE ON attachment BEGIN
  UPDATE sse_revision SET memo = memo + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_attachment_delete AFTER DELETE ON attachment BEGIN
  UPDATE sse_revision SET memo = memo + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_reaction_insert AFTER INSERT ON reaction BEGIN
  UPDATE sse_revision SET memo = memo + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_reaction_update AFTER UPDATE ON reaction BEGIN
  UPDATE sse_revision SET memo = memo + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_reaction_delete AFTER DELETE ON reaction BEGIN
  UPDATE sse_revision SET memo = memo + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_space_insert AFTER INSERT ON space BEGIN
  UPDATE sse_revision SET space = space + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_space_update AFTER UPDATE ON space BEGIN
  UPDATE sse_revision SET space = space + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_space_delete AFTER DELETE ON space BEGIN
  UPDATE sse_revision SET space = space + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_space_member_insert AFTER INSERT ON space_member BEGIN
  UPDATE sse_revision SET space = space + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_space_member_update AFTER UPDATE ON space_member BEGIN
  UPDATE sse_revision SET space = space + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_space_member_delete AFTER DELETE ON space_member BEGIN
  UPDATE sse_revision SET space = space + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_space_invitation_insert AFTER INSERT ON space_invitation BEGIN
  UPDATE sse_revision SET space = space + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_space_invitation_update AFTER UPDATE ON space_invitation BEGIN
  UPDATE sse_revision SET space = space + 1 WHERE id = 1;
END;

CREATE TRIGGER sse_space_invitation_delete AFTER DELETE ON space_invitation BEGIN
  UPDATE sse_revision SET space = space + 1 WHERE id = 1;
END;
