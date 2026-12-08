# Spatial Workbench

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/Z4L326AT14)

Spatial Workbench is a platform for designing and implementing spatial tools as agent-first services.

Spatial operations are exposed through clear schemas, inspectable inputs, and GeoJSON outputs. The browser workbench provides an interactive surface for drawing, testing, and inspecting geometry alongside the headless service API.

## Platform overview

Spatial Workbench provides a deployed agent-first runtime with:

- **Landing page:** [`workbench.dannymcvey.com`](https://workbench.dannymcvey.com)
  explains the callable-runtime model and provides a live API demonstration.
- **Interactive GIS:** [`/workbench-gis`](https://workbench.dannymcvey.com/workbench-gis)
  supports drawing, importing, inspecting, and editing.
- **Headless API:** [`/headless-demo`](https://workbench.dannymcvey.com/headless-demo)
  demonstrates `RandomPointsTool -> BufferTool -> ExportTool` against the deployed API.
- **Agent UI Components (`swb.ui.v0`):** [`/agent-ui-demo`](https://workbench.dannymcvey.com/agent-ui-demo)
  demonstrates the opinionated GIS component catalog (`LayerInput`, `SpatialSelection`, `ToolParameters`, `SpatialResult`, `ExecutionReceipt`, `SpatialPredicatePicker`, `GeometryComparison`) and OpenUI Lang adapter across Compact Card and Expanded Review Workspace layouts (`GET /api/agent-ui/catalog`).
- **Agent transport:** the thin MCP adapter exposes tool discovery and execution
  through the same headless runtime and state model.
- **AI boundary:** provider responses are normalized, transient failures have
  bounded retries/timeouts, and operational usage telemetry records provider,
  model, tokens, latency, and estimated cost without recording prompts or
  responses.

The current architecture is:

```text
browser / script / MCP client
            |
       POST /api/run
            |
   headless runtime + worker limits
            |
      tool registry + GeoJSON state
            |
 execution receipt + artifacts + spatial warnings
```

The hosted API is intentionally bounded for lightweight analysis. It is not a
general-purpose GIS processing cluster or a survey-grade measurement service.

---

## What is this?

Spatial Workbench is a small spatial tool runtime built around:
- Agent-callable tool definitions
- Structured parameters and execution receipts
- Server-side service endpoints for headless runs
- GeoJSON as the core data model
- A browser workbench for visual inspection and manual testing

Current spatial assumption:
- GeoJSON coordinates are interpreted as `EPSG:4326` `longitude,latitude`
- results are intended for lightweight web/runtime analysis, not engineering, cadastral, or survey-grade measurement
- when coordinates or geometry look suspicious, the headless API returns machine-readable spatial warnings instead of silently pretending everything is fine

Everything revolves around geometry as state and tools as first-class services.

Agents should be able to discover a tool, understand its input schema, run it, inspect the output, and chain the result into another spatial workflow. Humans should be able to use the same tools directly and see what happened.

---

## What you can do

- Draw points, lines, and polygons
- View live GeoJSON for everything on the map
- Run supported tools through the headless execution API
- Expose the headless API to agents through a thin MCP server
- Run spatial tools such as:
  - Random point generation
  - Buffers (`feet`, `meters`, `miles`, `kilometers`, `degrees`)
  - Grouping by distance
  - Clip, Erase, Dissolve (`DissolveTool` by attribute or into a single boundary), and A/B Geometry Comparison (`CompareTool` with overlap, only-in-A, only-in-B, and area/Jaccard metrics)
  - Spatial Join (`SpatialJoinTool` with `intersects`, `within`, `within_distance` predicates and `first_match` or numeric `summary` aggregations)
  - Select by Attribute
  - Export to GeoJSON, CSV, or WKT (single layer, selected features, or `"All layers"` full-workspace bundle)
  - AI-generated field values
  - Text-to-numeric conversion
- Convert any derived layer's `toolHistory` into an exportable, 1-click replayable `swb.spatial-expression.v1` workflow recipe
- Organize derived outputs under their parent source layers in the collapsible TOC hierarchy
- Configure durable workspace preferences (AI provider/model/key, default map extent, basemap, and TOC grouping) persisted via `localStorage` and cookies
- Upload external data (GeoJSON, CSV, XLSX with coordinates)
- See post-import summaries and coordinate warnings after Add Data ingest
- Zoom to individual layers or the current layer selection from the Contents pane
- Style a layer from its menu with a single symbol, categorical colors, or a graduated numeric ramp; reset to restore automatic styling
- Open on-demand layer properties for metadata, source, geometry, and tool history
- Generate geometry using AI prompts
- Inspect tool parameters and outputs directly

Nothing is hidden. If geometry is produced, it should be inspectable as data, visible in the workbench when useful, and portable into another tool call.

---

## Why this exists

Most GIS tools are either:
- Extremely powerful but heavy and opaque
- Or lightweight demos that are difficult for agents and automation to operate

Spatial Workbench sits in the middle. Its goals are:
- Make spatial tools easy for agents to call correctly
- Keep schemas, parameters, outputs, and provenance visible
- Support human + agent workflows without magic
- Make geometry tangible and explorable when visual context helps
- Keep spatial logic visible and debuggable

It provides spatial capabilities that can be used by people, agents, and services.

---

## Tool-driven by design

Tools are defined declaratively using a small model:
- Each tool declares its parameters
- Tool inputs can be serialized for service execution
- Execution returns GeoJSON and metadata that agents can inspect
- The browser UI can be generated from the same definitions
- Visual execution updates the map and GeoJSON state
- Tool metadata can be attached to outputs
- Layer identity, geometry, provenance, source, and UI hooks are normalized through a canonical layer model in `js/state.js` (see `docs/layer-model.md`)
- Declarative layer symbology (`swb.style.v1` — single, categorical, and graduated color ramps) and automatic `CompareTool` / `GroupTool` legends are documented in [`docs/layer-symbology.md`](docs/layer-symbology.md)
- TOC row behavior, parent-child result grouping, and per-layer actions follow a minimal row + ellipsis-menu model (see `docs/toc-action-model.md`)
- New tool work should follow the in-repo implementation guide (see `docs/creating-new-tools.md`)
- The hosted `POST /api/run` endpoint runs inside a bounded, worker-isolated workload envelope (see `docs/hosted-workload-envelope.md`)
- Opinionated GIS component contracts (`swb.ui.v0`) for agent-generated interfaces are specified in `docs/agent-ui-components-plan.md`
- Deep-dive, blog-post-style feature profiles with architecture diagrams and code samples are available in [`docs/feature-profiles.md`](docs/feature-profiles.md)
- Mobile strategy, GIS web app UX reference patterns, and basemap/OpenFreeMap architecture decisions are documented in [`docs/ux-and-mobile-strategy.md`](docs/ux-and-mobile-strategy.md)

This borrows from desktop GIS geoprocessing tools, but the direction is smaller, service-oriented, and agent-friendly.

If you want to add a new spatial operation, add a tool that can run as a service as well as through the UI.

---

## AI as a geometry producer

AI-generated features are treated the same as user-drawn geometry. They:
- Return GeoJSON
- Appear on the map
- Can be edited, buffered, exported, or analyzed

There is no special “AI layer”. AI is just another way to create shapes.

The broader goal is agent-in-the-loop spatial reasoning: agents can propose, call, compare, and refine geometry-producing tools while humans can inspect and intervene.

---

## Who this is for

- Developers building spatial tools for agents
- GIS developers who want a lighter, inspectable runtime
- People designing human + agent spatial workflows
- Anyone experimenting with AI + geometry
- People learning spatial concepts visually

You do not need ArcGIS, QGIS, or credentials to use this.

---

## Scope

Spatial Workbench supports a clear execution path: discover a headless tool,
submit request-scoped GeoJSON state, execute in a bounded worker, inspect the
execution receipt and spatial warnings, and pass the returned state to the next
call. The hosted API is designed for lightweight spatial analysis and bounded
service workloads; it is not a general-purpose GIS processing cluster or a
survey-grade measurement service.

---

## Planned capabilities

Planned capabilities focus on making the runtime repeatable for agents:

- Provider fallback after the normalized AI/retry/telemetry foundation
- Replayable multi-step workflows with execution receipts and artifact links
- More tool contracts with examples, preconditions, and deterministic fixtures
- Intersection, geocoding, enrichment, and suitability workflows
- Additional geometry scoring services
- Provenance and replayable workflows
- Educational “modes” for learning geometry concepts

See the open GitHub issues for the active queue. Changes should be delivered
through pull requests so the runtime, docs, tests, and deployment behavior are
reviewable together.

---

## Running locally

Use Node 24.22.1 or a later patch on the Node 24 line. `.nvmrc` and
`.node-version` select the tested release; npm and server startup reject older
or unsupported runtimes. Run `nvm install && nvm use` if using nvm.
See [runtime upgrade and deployment verification](docs/node-runtime-upgrade.md)
before updating a hosted service.

```bash
npm install
npm run test:headless
npm run demo:headless
npm run test:mcp
npm run build
npm start
```

For the narrow headless proof specifically:

```bash
npm run test:headless
npm run demo:headless
```

This exercises the local deterministic `RandomPointsTool -> BufferTool -> ExportTool` path and writes `artifacts/headless-demo.geojson`.

## MCP server

Spatial Workbench also includes a thin MCP server that wraps the existing headless API:

```bash
npm run mcp:server
```

By default it starts a local ephemeral Workbench API and exposes five MCP tools:

- `list_tools` -> wraps `GET /api/run`
- `get_runtime_info` -> wraps `GET /api/state`
- `inspect_state` -> summarizes caller-provided serialized state without persisting it
- `run_tool` -> wraps `POST /api/run`
- `run_spatial_expression` -> wraps `POST /api/expressions/run`

What those tools are for:

- `list_tools` returns the current Workbench headless tool catalog, notes, and request shape
- `get_runtime_info` returns runtime capabilities, limits, spatial assumptions, and the request-scoped session model
- `inspect_state` returns layer and selection summaries for the supplied state, keeping state ownership with the caller
- `run_tool` executes one supported tool against request-scoped serialized `state`
- `run_spatial_expression` executes a whole `swb.spatial-expression.v1` tool chain in one call and returns per-step receipts plus the final state

Typical MCP flow:

1. call `list_tools`
2. choose a supported Workbench tool key such as `RandomPointsTool`, `BufferTool`, or `ExportTool`
3. call `run_tool` with `tool`, `params`, and `state`
4. pass the returned `state` into the next `run_tool` call unchanged
5. inspect the returned `execution` receipt for timing, input layer ids, output layer ids, and feature counts

Example `run_tool` arguments shape:

```json
{
  "tool": "BufferTool",
  "params": {
    "Input Layer": "source-layer",
    "Distance": 5,
    "Units": "miles"
  },
  "state": {
    "layers": [
      {
        "id": "source-layer",
        "name": "Source Layer",
        "geojson": {
          "type": "FeatureCollection",
          "features": []
        }
      }
    ],
    "bbox": [-118.5, 33.5, -117.5, 34.5]
  }
}
```

The returned result includes:

- `ok`
- `status`
- `output`
- `state`
- `execution`
- `spatial`

`spatial` declares the current runtime assumptions (`EPSG:4326`, longitude/latitude ordering, Turf-based measurement model) and carries structured warnings such as projected-looking coordinates, reversed coordinate order, null geometry, or skipped features.

This is intentionally thin. The MCP layer does not reinterpret Workbench state or invent session semantics in v1; it simply exposes the existing headless API seam to MCP clients.

To point it at a live deployment instead:

```bash
HEADLESS_API_URL=https://workbench.dannymcvey.com npm run mcp:server
```

### Use with Codex

Codex runs MCP servers locally. The Spatial Workbench MCP process therefore
stays on the same machine as Codex, while it sends bounded spatial-execution
requests to the hosted Workbench API.

1. Clone this repository and install its dependencies:

   ```bash
   git clone https://github.com/danmaps/Spatial-Workbench.git
   cd Spatial-Workbench
   npm install
   ```

2. Add this server to Codex's MCP configuration, replacing
   `/absolute/path/to/Spatial-Workbench` with the path to your clone:

   ```toml
   [mcp_servers.spatial_workbench]
   command = "npm"
   args = ["run", "mcp:server"]
   cwd = "/absolute/path/to/Spatial-Workbench"
   env = { HEADLESS_API_URL = "https://workbench.dannymcvey.com" }
   ```

3. Restart Codex so it starts the server. Ask Codex to call `get_runtime_info`
   or `list_tools` to confirm the connection.

The MCP server does not expose a separate public endpoint. It is a local
adapter for Codex; the hosted service is the guarded Workbench execution API.

To verify the MCP layer locally:

```bash
npm run test:mcp
```

See `docs/mcp-server.md` for the first-pass scope and contract.

## Production / service mode

For a durable deployment, build the frontend bundle and run the Express server directly instead of `nodemon`:

```bash
npm install
npm run build
PORT=3003 npm run start:prod
```

Recommended environment variables:

```bash
PORT=3003
CORS_ORIGINS=https://workbench.dannymcvey.com
# Default hosted provider key for server-side AI requests
# OPENROUTER_API_KEY=...
# Optional direct-provider key
# OPENAI_API_KEY=...
```

A `systemd --user` service can wrap the production start command and restart it automatically on failure.

## AI provider configuration

The hosted AI routes are:

- `POST /api/ai_structured` for structured JSON responses
- `POST /api/ai_geojson` for GeoJSON generation
- `GET /api/providers` for available provider/model metadata

OpenRouter is the default hosted provider for the GIS experience and provides
the unified gateway for model/provider routing. Ollama remains available as a
local/offline option, and OpenAI is supported directly. Direct OpenAI requests
use `OPENAI_API_KEY`; OpenRouter requests use `OPENROUTER_API_KEY`.
AI request behavior can be tuned with:

```bash
AI_REQUEST_TIMEOUT_MS=30000
AI_MAX_RETRIES=2
# Optional OpenRouter model fallback chain, comma-separated
OPENROUTER_FALLBACK_MODELS=anthropic/claude-3.5-sonnet,google/gemini-2.0-flash
# Optional JSON pricing overrides for usage telemetry
AI_PRICING_JSON='{"openai":{"gpt-4o":{"input":0.0025,"output":0.01}}}'
```

See [`docs/ai-provider-contract.md`](docs/ai-provider-contract.md) for the
normalized response, OpenRouter integration, retry/error categories, and
privacy-safe usage telemetry. OpenRouter-reported usage cost is preferred;
local pricing is only a fallback for direct providers or missing provider data.

## Development checks

The main verification commands are:

```bash
npm test                         # full Jest suite
npm run test:headless            # headless/runtime guardrails
npm run test:mcp                 # MCP protocol coverage
npm run spec:check               # detect tool-spec drift
npm run build                    # browser bundle
```

The hosted headless API also enforces request size, feature, vertex,
concurrency, timeout, and rate limits. See
[`docs/hosted-workload-envelope.md`](docs/hosted-workload-envelope.md).
