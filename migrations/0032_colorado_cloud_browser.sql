-- Colorado's leftover list is now read by Cloudflare's cloud browser (Browser Run) at most every
-- 55 minutes, so it no longer depends on the owner's computer. The computer's browser job still
-- saves to snapshots and acts as a backup. Data-only change, applied through the D1 connector.
UPDATE sources
  SET parser_config = '{"format":"colorado","staleHours":14,"cloud":{"url":"https://cpw.state.co.us/documents/leftover.pdf","everyMinutes":55}}',
      notes = 'Leftovers need no preference points. Read from CPW''s list viewer by Cloudflare''s cloud browser (hourly); a browser job on the owner''s computer is the backup. CPW updates the list hourly.'
  WHERE id = 'co-leftover';
