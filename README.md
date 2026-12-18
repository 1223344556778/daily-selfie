# Daily

Jeden Tag ein Selfie, am Ende ein Zeitraffer. Web-App für den iPhone-Home-Bildschirm.

- `docs/`: die App (GitHub Pages)
- `supabase/functions/selfie/`: Server-Funktion (Upload, Fotoliste, Push-Erinnerung)
- Fotos liegen in einem privaten Supabase-Speicher, Zugriff nur mit dem App-Schlüssel.
- Erinnerung: pg_cron alle 15 Min., die Funktion schickt im Zeitfenster eine Push-Nachricht, solange heute kein Foto da ist.
