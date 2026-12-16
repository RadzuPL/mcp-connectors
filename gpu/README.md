# gpu connector

*([Polska wersja poniżej ↓](#polski))*

A small, read-only MCP server for NVIDIA GPU state, written for this repo, behind the same
authenticating front end as the other connectors ([`../gateway/`](../gateway/README.md)).

It does not talk to the GPU itself. It reads the JSON snapshot of an
[Nvidia Status](https://github.com/edddeduck/nvidia-status) exporter (`edddeduck/nvidia-status`,
`GET /json`, port 9835), which already gathers everything (`nvidia-smi`, BAR0 junction and
VRAM temperatures, NVML encoder sessions, PIDs mapped to containers), and turns it into a
few lines of text. So this container needs no GPU, no `--runtime=nvidia` and no privileges.

Why not the `metrics` connector: Glances' MCP server exposes **resources only, no tools**,
so a model cannot read it on its own; a person has to attach a resource by hand first. This
connector exposes tools, so the model calls it when it needs GPU data.

## Tools

| Tool | Returns |
|---|---|
| `status` | per GPU about five lines: P-state, temps (core / junction / VRAM, slowdown and shutdown thresholds), fan, utilisation (gpu / mem / enc / dec), VRAM used/total, power draw/limit, **active** throttle reasons, NVENC sessions if any, and the processes on that GPU with their container. Args: `gpu` (index, default all), `detail` (adds clocks, power-limit range, PCIe link and bandwidth, throttle time since driver load, vendor / vbios / driver / CUDA) |
| `raw` | the exporter's JSON for one GPU, or one section of it (`temp`, `util`, `clocks_mhz`, `power_w`, `memory_mb`, `pcie`, `throttle`, `info`, `encode`, `decode`, `processes`). For the rare field `status` does not show |

Example `status` answer (two RTX 3060):

```
2 GPUs @ 2026-12-15 22:19:23
GPU0 NVIDIA GeForce RTX 3060 | P2
  temp core 54°C, junction 66, vram 62 (slowdown 98, shutdown 101) | fan 41%
  util gpu 35% mem 12% enc 0% dec 0% | VRAM 8123/12884 MB | power 92.3/170 W
  throttle: none
  processes: ollama 7980 MB sm 33%
GPU1 NVIDIA GeForce RTX 3060 | P8
  ...
```

## Architecture and security

```
MCP client (streamable-HTTP, bearer token)
   -> mcp-gpu-connector (token check + supergateway, stdio -> streamable-HTTP)
       -> nvidia-status exporter, GET /json only
```

The exporter has **no authentication** and also serves `POST /api/settings` and
`POST /power_limit`. This server builds exactly one request, `GET <NVIDIA_STATUS_URL>/json`;
the tests check that nothing else is ever sent. `raw` can return the GPU serial number
(`info.serial`); `status` never does.

Each call makes the exporter run `nvidia-smi` a few times, so an answer takes about one or
two seconds. The timeout is 20 s.

## Configuration

| Variable | Required | Example | Notes |
|---|---|---|---|
| `NVIDIA_STATUS_URL` | yes | `http://192.168.1.100:9835` | the exporter as seen from this container. If the connector sits on its own Docker network (as recommended in the root README), use the host IP and the exporter's published port; on the same network, `http://nvidia-status:9835` |
| `MCP_BEARER_TOKEN_FILE` | yes (or `MCP_BEARER_TOKEN`) | `/run/secrets/mcp_bearer_token` | see the [gateway README](../gateway/README.md#token) |
| `MCP_PATH_PREFIX` | no | `/gpu` | for a hostname shared by several connectors: tunnel path rule `^/gpu(/.*)?$`, client URL `https://<host>/gpu/mcp` (see the [gateway README](../gateway/README.md)) |
| `TZ` | no | `Europe/Warsaw` | time zone of the snapshot time in answers |

On the exporter, `ENABLE_JSON` must be on (it is by default). If it is off, the tool says so
in one line.

Image: `ghcr.io/<owner>/mcp-connectors/gpu:latest`, built by
[`build-gpu.yml`](../.github/workflows/build-gpu.yml). Port 8000, path `/mcp`. Unraid
template: [`unraid/mcp-gpu-connector.xml`](unraid/mcp-gpu-connector.xml).

## Verify

From the Docker host, in the connector's network (replace the token):

```
docker run --rm --network mcp_network curlimages/curl -s -X POST http://mcp-gpu-connector:8000/mcp -H "Authorization: Bearer TOKEN" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"status","arguments":{}}}'
```

Without the token the answer must be `401`. If `status` says `cannot reach Nvidia Status`,
check reachability first: `docker run --rm --network mcp_network curlimages/curl -s -o /dev/null -w '%{http_code}\n' http://HOST_IP:9835/json`.

## Tests

```
node gpu/test-server.js
```

Runs the server against a fake exporter (also in CI before the image is built).

---

<a id="polski"></a>
## Polski

*([English version above ↑](#gpu-connector))*

Mały serwer MCP tylko do odczytu, pokazujący stan kart NVIDIA, napisany na potrzeby tego
repo, za tym samym frontem z tokenem co pozostałe konektory ([`../gateway/`](../gateway/README.md)).

Nie rozmawia z GPU bezpośrednio. Czyta JSON eksportera
[Nvidia Status](https://github.com/edddeduck/nvidia-status) (`edddeduck/nvidia-status`,
`GET /json`, port 9835), który już zbiera wszystko (`nvidia-smi`, temperatury junction i
VRAM z BAR0, sesje enkodera z NVML, PID-y przypisane do kontenerów), i zamienia go na kilka
linii tekstu. Ten kontener nie potrzebuje więc GPU, `--runtime=nvidia` ani uprawnień.

Dlaczego nie konektor `metrics`: serwer MCP Glances wystawia **tylko zasoby, bez narzędzi**,
więc model nie może go odczytać sam; człowiek musi najpierw ręcznie dołączyć zasób. Ten
konektor wystawia narzędzia, więc model woła go, kiedy potrzebuje danych o GPU.

### Narzędzia

| Narzędzie | Zwraca |
|---|---|
| `status` | na każde GPU około pięciu linii: P-state, temperatury (core / junction / VRAM, progi slowdown i shutdown), wentylator, obciążenie (gpu / mem / enc / dec), VRAM zajęte/całość, pobór/limit mocy, **aktywne** powody throttlingu, sesje NVENC jeśli są, oraz procesy na tej karcie z nazwą kontenera. Argumenty: `gpu` (indeks, domyślnie wszystkie), `detail` (dodaje zegary, zakres limitu mocy, link PCIe i przepustowość, czas throttlingu od załadowania sterownika, producenta / vbios / sterownik / CUDA) |
| `raw` | JSON eksportera dla jednego GPU albo jednej jego sekcji (`temp`, `util`, `clocks_mhz`, `power_w`, `memory_mb`, `pcie`, `throttle`, `info`, `encode`, `decode`, `processes`). Na rzadkie pole, którego `status` nie pokazuje |

### Architektura i bezpieczeństwo

```
MCP client (streamable-HTTP, bearer token)
   -> mcp-gpu-connector (sprawdzenie tokenu + supergateway, stdio -> streamable-HTTP)
       -> eksporter nvidia-status, tylko GET /json
```

Eksporter **nie ma uwierzytelniania** i wystawia też `POST /api/settings` oraz
`POST /power_limit`. Ten serwer buduje dokładnie jedno żądanie, `GET <NVIDIA_STATUS_URL>/json`;
testy sprawdzają, że nic innego nigdy nie wychodzi. `raw` może zwrócić numer seryjny karty
(`info.serial`); `status` nigdy.

Każde wywołanie każe eksporterowi kilka razy uruchomić `nvidia-smi`, więc odpowiedź trwa
około sekundy lub dwóch. Timeout to 20 s.

### Konfiguracja

| Zmienna | Wymagana | Przykład | Uwagi |
|---|---|---|---|
| `NVIDIA_STATUS_URL` | tak | `http://192.168.1.100:9835` | eksporter widziany z tego kontenera. Jeśli konektor stoi we własnej sieci Dockera (jak zaleca główne README), podaj IP hosta i opublikowany port eksportera; w tej samej sieci `http://nvidia-status:9835` |
| `MCP_BEARER_TOKEN_FILE` | tak (albo `MCP_BEARER_TOKEN`) | `/run/secrets/mcp_bearer_token` | zobacz [README bramki](../gateway/README.md#token) |
| `MCP_PATH_PREFIX` | nie | `/gpu` | gdy kilka konektorów dzieli jedną nazwę hosta: reguła ścieżki w tunelu `^/gpu(/.*)?$`, adres w kliencie `https://<host>/gpu/mcp` (zobacz [README bramki](../gateway/README.md)) |
| `TZ` | nie | `Europe/Warsaw` | strefa czasowa godziny pomiaru w odpowiedziach |

Na eksporterze musi być włączone `ENABLE_JSON` (domyślnie jest). Jeśli jest wyłączone,
narzędzie mówi to jedną linią.

Obraz: `ghcr.io/<owner>/mcp-connectors/gpu:latest`, budowany przez
[`build-gpu.yml`](../.github/workflows/build-gpu.yml). Port 8000, ścieżka `/mcp`. Szablon
Unraid: [`unraid/mcp-gpu-connector.xml`](unraid/mcp-gpu-connector.xml).

### Weryfikacja

Na hoście Dockera, w sieci konektora (podmień token):

```
docker run --rm --network mcp_network curlimages/curl -s -X POST http://mcp-gpu-connector:8000/mcp -H "Authorization: Bearer TOKEN" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"status","arguments":{}}}'
```

Bez tokenu odpowiedź musi być `401`. Jeśli `status` mówi `cannot reach Nvidia Status`,
sprawdź najpierw osiągalność: `docker run --rm --network mcp_network curlimages/curl -s -o /dev/null -w '%{http_code}\n' http://IP_HOSTA:9835/json`.

### Testy

```
node gpu/test-server.js
```

Uruchamia serwer na fałszywym eksporterze (w CI także przed zbudowaniem obrazu).
