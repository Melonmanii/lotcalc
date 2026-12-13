# LotCalc

Lot Size Calculator für MetaTrader 5 (Konto in USD) als installierbare Web-App (PWA).

- Forex-Majors, XAUUSD, GER40, NAS100, US30, US500
- Fester Risikobetrag in $, Entry/SL/TP als Preis, Long/Short wird automatisch erkannt
- Spread & Kommission optional, Verlauf, Lot kopieren, offline nutzbar
- Kerzen-Chart (TradingView Lightweight Charts, Daten von Twelve Data) mit ziehbaren Entry/SL/TP-Linien
- Risiko-Schnellwahl, TP per R, Teilschließung bei xR, Stop/Limit-Erkennung

Lightweight Charts™ © TradingView, Inc. – Apache License 2.0 (siehe `lib/LICENSE-lightweight-charts.txt`).

Live: https://melonmanii.github.io/lotcalc/

## Einkaufsliste (`einkauf/`)

Einkaufsliste als eigene PWA: https://melonmanii.github.io/lotcalc/einkauf/

- Mengen werden erkannt („2 Milch“, „500g Hack“, „Eier 10“), doppelte Einträge zusammengezählt
- Automatische Sortierung nach Laufweg im Markt; korrigierte Kategorien werden gemerkt
- Vorschläge aus dem, was oft gekauft wird; mehrere Listen (z. B. Baumarkt)
- Antippen = abhaken, nach links wischen = löschen, mit Rückgängig
- Teilen als Text (WhatsApp) und geteilte Listen wieder einfügen; Bildschirm anlassen beim Einkaufen
- Alles lokal im Browser gespeichert, offline nutzbar, Sicherung als JSON
- Gemeinsam einkaufen: Familie anlegen oder per Code/Link beitreten, Live-Abgleich über Supabase
  (Schema: `einkauf/supabase.sql`, Logik: `einkauf/sync.js`), Änderungen offline werden nachgesendet

supabase-js © Supabase – MIT License (siehe `einkauf/lib/LICENSE-supabase-js.txt`).
