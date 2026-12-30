# Avstemninger

Medlemmer kan samle inn svar på ett spørsmål der samtalen allerede foregår.
Velg «Avstemning» i «Nytt innlegg» under Beskjeder eller i «Ny tråd» under
Forum. Medlemmet stemmer i selve innlegget eller tråden. Funksjonen bruker
de eksisterende rutene og trenger ingen ny meny eller eget navnerom.

`requireMe()` gjelder både opprettelse og stemming. Målgruppen følger
innlegget, også når «Bare styret» er valgt. Utkast og låste tråder tar ikke
imot stemmer. Forfatteren og moderatorer (`posts.publish` på veggen,
`forum.moderate` i forumet) kan avslutte og åpne avstemningen igjen.

Hver deltaker kan endre eller trekke stemmen mens avstemningen er åpen.
Resultatet viser antall og andel av deltakerne per alternativ. Ved flervalg
kan summen overstige 100 %. Som standard får andre aldri se hvem som valgte hva.

Den som lager avstemningen, kan velge «Vis hvem som har stemt». Da ser alle
som har tilgang til avstemningen, navnene under hvert alternativ. Det står i
avstemningen før man stemmer, og valget låses ved publisering. Avstemninger
fra før valget fantes, forblir uten navn. Serveren sender bare navn når
valget er på (`polls.show_voters`).

Databasen knytter stemmen til medlemskontoen for å håndheve én besvarelse
per medlem. Dette er derfor ikke et system for hemmelige valg.
