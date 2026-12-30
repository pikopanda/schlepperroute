# GrünSpur

Routenplaner und Navigation für landwirtschaftliche Fahrzeuge. Läuft im Browser auf Rechner, Tablet und Handy, ohne Installation und ohne API-Schlüssel.

## Starten

Am Rechner im Projektordner:

```powershell
powershell -ExecutionPolicy Bypass -File server.ps1
```

Dann http://localhost:8080 öffnen.

Für Handy und Tablet muss der Ordner auf einem Webspace mit **HTTPS** liegen (z. B. GitHub Pages, Netlify, eigener Webspace). Ohne HTTPS geben Browser den GPS-Standort nicht frei. Es sind reine statische Dateien, ein Server-Programm ist nicht nötig. Danach im Handy-Browser „Zum Startbildschirm hinzufügen“ wählen.

## So wird gerechnet

1. BRouter berechnet eine Route mit eigenem Landwirtschaftsprofil (`js/profile.js`): Autobahnen und Kraftfahrstraßen gesperrt, für landwirtschaftlichen Verkehr freigegebene Wege erlaubt, Feldwege nach Befestigungsgrad.
2. Die App lädt Fahrverbote sowie Gewichts-, Achslast-, Höhen-, Breiten- und Längenbeschränkungen der Umgebung aus OpenStreetMap (`js/restrictions.js`) und in Nordrhein-Westfalen zusätzlich die amtlichen SEVAS-Daten der Kommunen (`js/sevas.js`).
3. Liegt ein Konflikt auf der Route, wird die Stelle gesperrt und neu gerechnet, bis die Route frei ist (`js/routing.js`).
4. Gibt es keine zulässige Route oder fehlen die Daten, sagt die App das ausdrücklich.

## Verkehrsverbote (StVO Anlage 2, `js/rules.js`)

| Zeichen | Bedeutung für den Schlepper | OpenStreetMap |
|---|---|---|
| 244.1 Fahrradstraße | verboten, wenn kein Zusatzzeichen freigibt | `bicycle_road=yes` |
| 250 | verboten | `vehicle=no` |
| 251 | verboten (mehrspuriges Kfz) | `motorcar=no` |
| 253 | verboten für Zugmaschinen, **unabhängig vom Gewicht** | `hgv=no` |
| 253 mit Massenangabe | verboten, wenn die zulässige Gesamtmasse samt Anhänger darüber liegt | `maxweightrating:hgv`, `maxweight:hgv` |
| 253 Durchgangsverkehr | Hinweis: Mautfreie land- und forstwirtschaftliche Fahrten gelten nicht als Durchgangsverkehr | nur SEVAS |
| 257-58 | Verbot für Kfz und Züge bis 25 km/h | `agricultural=no` (wird vorsichtshalber immer gemieden) |
| 260 | verboten | `motor_vehicle=no` |
| 262 bis 266 | Masse, Achslast, Breite, Höhe, Länge | `maxweight` usw. |
| 331.1 Kraftfahrstraße | immer gesperrt (§ 18 StVO: nur über 60 km/h) | `motorroad=yes` |

- „Landwirtschaftlicher Verkehr frei“ hebt das Verbot auf. Das gilt nur für land- oder forstwirtschaftliche Fahrten.
- „Anlieger frei“ nutzt die App nur, wenn Start, Ziel oder Zwischenziel daran liegt oder anders nicht erreichbar ist, nicht zur Durchfahrt.
- Zeitlich begrenzte Verbote werden für die geplante Abfahrt geprüft. Unverständliche Zeitangaben gelten als Verbot.
- Verbote für nur eine Fahrtrichtung werden berücksichtigt.
- Fehlende Verbote kannst du selbst eintragen: auf die Straße tippen, „Straße hier für mich sperren“. Die Sperre bleibt auf dem Gerät.

## Sperrungen

Eine GitHub-Aufgabe (`.github/workflows/sperrungen.yml`) sammelt mehrmals täglich offene Meldungen (`sammler/`) und legt sie im Zweig `daten` ab. Geplant ist jede Stunde, tatsächlich startet GitHub die Aufgabe oft nur alle paar Stunden. Die App lädt nur diese eine Datei, ohne Anmeldung. Gespeichert werden Straße, Art, Zeitraum, Lage und Restmaße, keine Ansprechpartner. Die Daten sind vereinfacht und auf etwa 1 m gerundet.

| Quelle | Lizenz |
|---|---|
| [Stadt Dortmund](https://open-data.dortmund.de) | dl-de/zero-2-0 |
| [Stadt Herne](https://geodaten.herne.de) | dl-de/zero-2-0 |
| [Stadt Münster](https://opendata.stadt-muenster.de/dataset/baustellen) | [dl-de/by-2-0](https://www.govdata.de/dl-de/by-2-0) |
| [Freistaat Sachsen, SPERRINFOSYS](https://www.list.sachsen.de) | [dl-de/by-2-0](https://www.govdata.de/dl-de/by-2-0) |
| [Schleswig-Holstein und Niedersachsen](https://dienste.gdi-sh.de) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |

Schleswig-Holstein und Niedersachsen fragt die App direkt ab, und nur, wenn der Kartenausschnitt dort liegt: Der dortige Server nimmt aus dem GitHub-Netz keine Verbindungen an, erlaubt aber den Abruf im Browser.

Baustellen aus OpenStreetMap gelten überall. Mit eigenem TomTom-Schlüssel kommen weitere Meldungen dazu. Sperrungen werden beim Planen und alle 5 Minuten während der Navigation geprüft.

## Grenzen

- SEVAS gibt es nur für NRW, und nicht jede Gemeinde meldet dort (Ende 2026 z. B. nicht Olfen, Datteln und Selm). Bekannte Lücken stehen in `js/corrections.js` und gelten für alle Nutzer.
- Auch SEVAS ersetzt die Schilder nicht. In anderen Bundesländern beruht die Prüfung allein auf OpenStreetMap.

- Die Prüfung ist nur so gut wie OpenStreetMap. Nicht eingetragene Schilder kennt die App nicht. Kleine Brücken ohne Traglastangabe werden als Warnung gezeigt.
- Nicht jede Sperrung ist gemeldet. In Nordrhein-Westfalen liefern bisher nur Dortmund, Herne und Münster offene Meldungen.
- Verkehr.NRW wird bewusst nicht benutzt: Die Nutzungsbedingungen erlauben keine abgeleiteten Produkte. Dieselben Landesdaten gibt es frei lizenziert in der Mobilithek, aber nur mit Konto.
- Genehmigte Strecken für Übermaß sind nicht enthalten.
- Google Maps übernimmt keine fertigen Routen. Der Link gibt bis zu 9 Zwischenpunkte weiter, wahlweise in Etappen mit dichteren Punkten und Prüfhalt dazwischen. Dazwischen rechnet Google selbst, Abweichungen sind möglich.

## Benutzte Dienste

Start, Ziel und Position (bei Neuberechnung) gehen an: brouter.de, Overpass (overpass-api.de, kumi.systems, private.coffee), sevas.nrw.de (Kartenausschnitt und Gemeindenamen, nur NRW), wfs.nrw.de (Gemeindegrenzen zum Kartenausschnitt, nur NRW), photon.komoot.io (Ortssuche), raw.githubusercontent.com (Sperrungen), dienste.gdi-sh.de (nur der grobe Kartenausschnitt, nur in Schleswig-Holstein und Niedersachsen), api.tomtom.com (nur der Kartenausschnitt, nur mit eigenem Schlüssel), routing.openstreetmap.de (nur beim Google-Link). Karte: openfreemap.org. Kartenbibliothek: unpkg.com. Das sind kostenlose Gemeinschaftsdienste ohne Verfügbarkeitsgarantie. Für viele Nutzer sollte BRouter selbst betrieben werden.

Daten: © OpenStreetMap-Mitwirkende (ODbL). Gemeindegrenzen: Geobasis NRW, Datenlizenz Deutschland Zero 2.0. SEVAS: NRW.Mobidrom GmbH, Datenlizenz Deutschland Zero 2.0.
