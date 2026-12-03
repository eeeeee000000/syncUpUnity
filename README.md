# syncUp

![syncUp](docs/syncUp.jpg)

## Beskrivning

Skolprojekt. En chatt där man pratar med någon slumpad, anonymt eller med konto. Finns som app i Unity och som hemsida, och båda kan chatta med varandra.

## Testa direkt

**https://syncup-ptcn.onrender.com**

Inget behöver installeras. Öppna länken i två flikar (eller på datorn och mobilen) för att chatta med dig själv, eller tryck **Bot** för att prata med testboten. Servern somnar när ingen använt den på en stund, så första laddningen kan ta upp till en minut.

Film: [docs/syncUp.mp4](docs/syncUp.mp4)

## Funktioner

- Matchning på gemensamma intressen
- Ämnesrum för varje intresse, öppna för alla
- Sparade chattar och gruppchattar för den som är inloggad, i både appen och på webben
- Grupper kan döpas om, och den som skapade gruppen kan ta bort folk
- Slumpade frågor att prata om, reaktioner och "skriver..."
- Telefonnummer, mejl och fula ord döljs
- Rapportering och adminpanel med QR-kod för att bjuda in
- syncBot att testa med när ingen annan är online

## Teknik

- **Server:** Node.js utan några paket. Egen WebSocket-server (`server/miniws.js`).
- **Webb:** HTML, CSS och JavaScript (`server/public/`).
- **App:** Unity 6 och C# (`Assets/Scripts/`).
- **Konton och chattar:** sparas som JSON-filer lokalt, och i en Upstash Redis-databas online. Lösenord hashade med scrypt.
- **Drift:** Render, uppdateras automatiskt från GitHub.

Mer om hur allt fungerar: [docs/TEKNIK.md](docs/TEKNIK.md)

## Filer

| Mapp | Innehåll |
|---|---|
| `server/` | Servern, adminpanelen och tester |
| `server/public/` | Webbversionen |
| `Assets/` | Unity-projektet |
| `docs/` | Bild, film och teknisk beskrivning |

## Köra lokalt

Kräver [Node.js](https://nodejs.org). Dubbelklicka på `Starta syncUp.bat` eller tryck Play i Unity.

Tester: `cd server` och `npm test`.

## Spara konton och chattar online

Render tömmer disken varje gång servern startar om, så online behövs en databas. Den är gratis:

1. Skapa en Redis-databas på [upstash.com](https://upstash.com).
2. Kopiera **REST URL** och **REST Token** från databasens sida.
3. Lägg in dem på Render under *Environment* som `UPSTASH_REDIS_REST_URL` och `UPSTASH_REDIS_REST_TOKEN`.

Utan dem fungerar allt ändå, men konton och chattar försvinner när servern startar om.
