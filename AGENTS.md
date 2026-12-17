# Zusammenarbeit an Leseweg

Der Betreiber möchte alle abgeschlossenen Projektänderungen in GitHub halten.
Nach passenden erfolgreichen Prüfungen die Änderungen committen und nach
`origin` pushen. Bei einem blockierten Push den lokalen Stand erhalten und klar
angeben, dass GitHub noch nicht aktualisiert ist. Fremde Änderungen nicht verwerfen.

Quellcode, Tests und öffentliche Konfiguration gehören ins Repository.
Zugangsdaten, private VAPID-Schlüssel, OAuth-Token, persönliche Lesedaten und
Sicherungen dürfen nicht eingecheckt werden. `.secrets/` bleibt ignoriert.

Die App läuft auf dem Heimserver; ein Push allein veröffentlicht dort nichts.
Neue Versionen spielt `npm run server:deploy` auf (siehe `README.md`). `main`
veröffentlicht nur noch die frühere Adresse leseweg.pages.dev, die zur neuen führt
und für Erinnerungen weiter den Cloudflare Worker nutzt.
