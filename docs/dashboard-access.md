# Race dashboard

Run the existing Node service with npm start. Visit http://127.0.0.1:8080/race/ on the host. The root page remains the ledger diagnostic. Follow the README for account bootstrap. Use unique ADMIN_PASSWORD and CREW_PASSWORD values before a new database is created or change the seeded passwords using the existing password tool. Keep the service on loopback unless protected transport and network access are configured.

Sign in as admin and choose Settings → Admin panel. Save a team label, car identifier, briefing and up to 12 extra pre-race items. Each save creates a settings revision in the ledger audit records. Changes appear on reload. Completed items and holds remain in the current record after a list change. Use Add crew member to create individual race-day accounts. Each member can change their password under Settings.

Team settings and accounts use the server. The current inspection, service history, display preferences, drivers and order lists remain browser-local per account. Sign-out revokes the API session and leaves local records on the device. Use trusted devices. Export inspection records before clearing browser storage.

The static GitHub preview uses a browser-only demo with no password entry. It cannot access the team server or create accounts. Never enter private information in the preview.
