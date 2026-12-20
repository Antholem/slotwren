-- The shared demo business (is_demo, Lumen Studio): visitors are its owners,
-- but may not upload or replace its logo (src/server/demo/guard.ts refuses
-- saving one; this stops the upload itself, which goes straight to Storage).
-- Restrictive: combined with AND on top of the owner policies.
create policy logos_not_demo_insert on storage.objects
  as restrictive
  for insert to authenticated
  with check (
    bucket_id <> 'logos'
    or (storage.foldername(name))[1] not in (
      select id::text from public.businesses where is_demo
    )
  );
--> statement-breakpoint
create policy logos_not_demo_update on storage.objects
  as restrictive
  for update to authenticated
  using (
    bucket_id <> 'logos'
    or (storage.foldername(name))[1] not in (
      select id::text from public.businesses where is_demo
    )
  );
--> statement-breakpoint
create policy logos_not_demo_delete on storage.objects
  as restrictive
  for delete to authenticated
  using (
    bucket_id <> 'logos'
    or (storage.foldername(name))[1] not in (
      select id::text from public.businesses where is_demo
    )
  );
