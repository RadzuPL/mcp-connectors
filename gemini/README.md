# gemini

*([Polska wersja poniżej ↓](#polski))*

MCP connector for image generation and editing with the Gemini API (Nano Banana). Zero dependencies, same gateway as the other connectors in this repo. Images only, no video.

Image: `ghcr.io/radzupl/mcp-connectors/gemini:latest`

## Tools

| Tool | What it does |
|---|---|
| `generate_image` | generates or edits an image, saves it to the image folder, returns the file name |
| `list_images` | newest files in the image folder |
| `status` | API key file check, today's spending, price list (no API call) |

No image data goes back to the model, so a picture does not fill the context. To edit a picture or use references, put the files in the image folder and pass their names in `input_images` (up to 4, PNG/JPEG/WebP, 7 MB each).

## Spending limit

`GEMINI_DAILY_LIMIT_USD` (default `0.50`) is reserved **before** each call and stored in the state folder, so parallel requests and restarts do not get past it. The amounts are estimates based on the list price of one output image ([pricing](https://ai.google.dev/pricing), checked 2026-11; update `MODELS` in `server.js` when prices change). Input and thinking tokens are billed on top, so also set a spend cap in AI Studio.

An error answer from the API or a failed connection gives the reservation back. A timeout or an answer without an image stays counted. A damaged counter file or an unreadable limit blocks generation.

| Model | 1K | 2K | 4K |
|---|---|---|---|
| `nano-banana` (`gemini-nano-banana-2.1`) | $0.0336 | $0.0504 | $0.113 |
| `pro` (`gemini-3-pro-image`), only with `GEMINI_ENABLE_PRO=true` | $0.134 | $0.134 | $0.24 |

## Privacy

Prompts and reference images are sent to Google with `store=false`. Use a key from a project with billing: image models have no free tier, and on the paid tier Google does not use the content to improve its products.

## Setup

1. Create the folder `/mnt/user/appdata/mcp-gemini` with the files `gemini_api_key` (the key only) and `bearer_token` (`openssl rand -hex 32`).
2. Add the container from `unraid/mcp-gemini-connector.xml` (network `mcp_network`).
3. Expose it like the other connectors, see [`docs/exposing-with-cloudflare-tunnel.md`](../docs/exposing-with-cloudflare-tunnel.md): tunnel to `http://mcp-gemini-connector:8000`, bearer token plus your access rules.

## Environment

| Variable | Meaning | Default |
|---|---|---|
| `GEMINI_API_KEY_FILE` | file with the API key (`GEMINI_API_KEY` also works, the file is preferred) | |
| `GEMINI_DAILY_LIMIT_USD` | daily limit in USD, `0` blocks generation | `0.50` |
| `GEMINI_ENABLE_PRO` | allow the pro model | `false` |
| `GEMINI_IMAGE_DIR` / `GEMINI_STATE_DIR` | folders inside the container | `/data/images`, `/data/state` |
| `GEMINI_HOST_PATH` | folder name shown in answers | image folder |
| `GEMINI_TIMEOUT_MS` | deadline of one API call | `90000` |
| `PUID` / `PGID` | owner of new files | `99` / `100` |
| `MCP_BEARER_TOKEN_FILE` | file with the bearer token checked by the gateway | |

The day changes at midnight of the container time zone (`TZ`).

## Tests

`node gemini/test-server.js` runs the tools against a mock API; it runs in CI before every build.

---

<a id="polski"></a>
## Polski

*([English version above ↑](#gemini))*

Connector MCP do generowania i edycji obrazów przez Gemini API (Nano Banana). Zero zależności, ten sam gateway co pozostałe connectory w tym repo. Tylko obrazy, bez wideo.

Obraz: `ghcr.io/radzupl/mcp-connectors/gemini:latest`

### Narzędzia

| Narzędzie | Co robi |
|---|---|
| `generate_image` | generuje lub edytuje obraz, zapisuje go w folderze obrazów, zwraca nazwę pliku |
| `list_images` | najnowsze pliki w folderze obrazów |
| `status` | sprawdzenie pliku klucza, dzisiejsze wydatki, cennik (bez wywołania API) |

Dane obrazu nie wracają do modelu, więc grafika nie zapycha kontekstu. Żeby edytować obraz albo użyć wzorców, wrzuć pliki do folderu obrazów i podaj ich nazwy w `input_images` (do 4, PNG/JPEG/WebP, po 7 MB).

### Limit wydatków

`GEMINI_DAILY_LIMIT_USD` (domyślnie `0.50`) jest rezerwowany **przed** każdym wywołaniem i zapisywany w folderze stanu, więc równoległe żądania i restarty go nie obejdą. Kwoty są szacunkiem z cennika jednego obrazu wyjściowego ([cennik](https://ai.google.dev/pricing), sprawdzony 2026-11; po zmianie cen popraw `MODELS` w `server.js`). Tokeny wejściowe i „myślenia” są liczone dodatkowo, dlatego ustaw też spend cap w AI Studio.

Odpowiedź z błędem albo nieudane połączenie zwraca rezerwację. Timeout lub odpowiedź bez obrazu zostają policzone. Uszkodzony plik licznika lub nieczytelny limit blokują generowanie.

### Prywatność

Prompty i obrazy wzorcowe idą do Google z `store=false`. Używaj klucza z projektu z billingiem: modele obrazowe nie mają darmowego tieru, a w płatnym Google nie wykorzystuje treści do ulepszania produktów.

### Instalacja

1. Utwórz folder `/mnt/user/appdata/mcp-gemini` z plikami `gemini_api_key` (sam klucz) i `bearer_token` (`openssl rand -hex 32`).
2. Dodaj kontener z `unraid/mcp-gemini-connector.xml` (sieć `mcp_network`).
3. Wystaw go jak pozostałe connectory, zobacz [`docs/exposing-with-cloudflare-tunnel.md`](../docs/exposing-with-cloudflare-tunnel.md): tunel na `http://mcp-gemini-connector:8000`, bearer token i twoje reguły dostępu.

Zmienne środowiskowe są w tabeli w części angielskiej. Doba zmienia się o północy według strefy kontenera (`TZ`).
