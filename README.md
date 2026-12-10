<div align="center">

<img src="https://raw.githubusercontent.com/crowkis/crowkis-sdk/main/assets/crowkis-banner.png" alt="Crowkis" width="100%" />

<p>
<a href="https://pypi.org/project/crowkis/"><b>PyPI</b></a> &nbsp;·&nbsp;
<a href="https://www.npmjs.com/package/@crowkis/client"><b>npm</b></a> &nbsp;·&nbsp;
<a href="https://hub.docker.com/r/crowkis/crowkis"><b>Docker</b></a> &nbsp;·&nbsp;
<b>Apache 2.0</b>
</p>

<p>
<a href="https://www.crowkis.com"><b>Website</b></a> &nbsp;·&nbsp;
<a href="https://www.crowkis.com/docs"><b>Documentation</b></a> &nbsp;·&nbsp;
<a href="https://hub.docker.com/r/crowkis/crowkis"><b>Docker Hub</b></a>
</p>

</div>

## About Crowkis

Users ask the same question in many different words, and an LLM app pays the model for
every one of them. Crowkis is a Redis-compatible cache and memory layer that sits between
your app and your model. When a new question means the same as one it has already
answered, it returns the stored answer and the model is not called.

It works with any provider: you wrap the call you already make. It also gives your agents
memory that survives restarts and stays separate for each tenant. The server is written in
Rust and runs as one Docker container.

This repository holds the **official client SDKs**.

| SDK | Install | Source |
|-----|---------|--------|
| **Python** | `pip install crowkis` | [`python/`](./python) |
| **Node / TypeScript** | `npm install @crowkis/client` | [`node/`](./node) |

## Quick start

**Python**, caching any model with a decorator:

```python
from crowkis import Crowkis

cache = Crowkis(tenant="my-app")

@cache.cached(ttl=3600)
def answer(prompt: str) -> str:
    return my_model(prompt)          # OpenAI, Anthropic, a local model, any of them

answer("How do refunds work?")       # miss → your model runs, result cached
answer("What's the refund process?") # semantic HIT → no model call
```

**Node**:

```js
const { Crowkis } = require("@crowkis/client");
const cache = new Crowkis({ tenant: "my-app" });

const answer = cache.cached(async (prompt) => myModel(prompt), { ttl: 3600 });
await answer("How do refunds work?");
await answer("What's the refund process?");   // semantic hit
```

Both SDKs also ship a LangChain semantic-cache adapter and durable agent memory. Full
docs: **[www.crowkis.com/docs](https://www.crowkis.com/docs)**.

## Run a server

```bash
docker run -d --name crowkis -p 127.0.0.1:6383:6383 -p 127.0.0.1:6384:6384 -e CROWKIS_PROTECTED_MODE=off -e CROWKIS_MANAGEMENT_BIND_HOST=0.0.0.0 -v crowkis-data:/data crowkis/crowkis:latest
# Reachable from this machine only. To serve other machines, publish 6383 and set
# -e CROWKIS_AUTH_TOKEN=<a long random secret> instead of CROWKIS_PROTECTED_MODE=off.
```

## Releasing

Tag a GitHub Release and the workflows publish both packages: Python to PyPI (Trusted
Publishing) and Node to npm. See [RELEASING.md](./RELEASING.md) for the one-time setup.

## Contributing

Issues and pull requests are welcome. The client SDKs are Apache-2.0 licensed and safe to
fork, embed, and ship.

<br/>

<table>
<tr>
<td width="96"><img src="https://raw.githubusercontent.com/crowkis/crowkis-sdk/main/assets/founder.jpg" width="84" alt="Mohit Rohilla" /></td>
<td>
Built with care by <b><a href="https://github.com/itsmohitrohilla">Mohit Rohilla</a></b>, founder & creator of Crowkis, engineering the intelligent cache & memory layer for the agentic era, in Rust. 🦀
</td>
</tr>
</table>

<sub>© 2026 Crowkis · Licensed under Apache-2.0 · <a href="https://www.crowkis.com">crowkis.com</a></sub>
