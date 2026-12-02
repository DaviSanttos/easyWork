# Extensoes (modulos)

Na interface: **Integracoes → Extensoes**. No codigo: pasta `modules/<id>/`. Ver tambem [PRINCIPIOS.md](PRINCIPIOS.md).

O nucleo descobre manifests, liga submodulos em cascata e expoe:

- API: `GET|POST|PUT /api/m/<modulo>/<rota>` (so responde se o submodulo da rota estiver ligado)
- UI estatica: `/modules/<id>/ui/*` (so se algum submodulo do modulo estiver ligado)

## manifest.json

Campos principais:

```json
{
  "id": "meu-modulo",
  "name": "Meu Modulo",
  "version": "0.1.0",
  "description": "Uma linha.",
  "permissions": ["github:read-prs"],
  "github_scopes": ["repo"],
  "cli": ["gh"],
  "config": [
    { "key": "org", "label": "Organizacao", "default": "" },
    { "key": "limite", "label": "Limite", "type": "number", "default": 30 }
  ],
  "backend": "backend.py",
  "submodules": [
    {
      "id": "lista",
      "name": "Lista",
      "defaultOn": true,
      "permissions": ["github:read-prs"],
      "nav": { "label": "Itens", "path": "/itens", "group": "Exemplo" }
    }
  ]
}
```

Regras:

- `id` = nome da pasta (`[a-z][a-z0-9-]{1,40}`).
- `default` de `config` deve ser generico (sem org/projeto de ninguem).
- `requires`: outros submodulos que precisam estar ligados (`["meu-modulo.lista"]`).
- `sensitive`: lista de permissoes que pedem confirmacao extra na UI (convencao).
- `nav.path` vira rota SPA; `group` agrupa o menu lateral.

## backend.py

```python
from easywork.app import Route

def register(ctx):
    def hello(req):
        return {"ok": True, "org": ctx.config().get("org", "")}

    return [Route("GET", "/hello", hello, "lista")]
```

`ctx` oferece:

| Campo | Uso |
|---|---|
| `ctx.github` | `rest_get`, `rest_get_page`, `graphql` (somente leitura) |
| `ctx.config()` | config do modulo em `~/.easywork/state.json` |
| `ctx.runs` | fila de execucoes do agente (`pr-review`) |
| `ctx.drafts` | rascunhos de review pendente |
| `ctx.ApiError(status, code, message, **extra)` | erro JSON para a UI |

Rotas com escrita no GitHub fora de `ghwrite.py` sao desencorajadas. Se precisar, documente e peca confirmacao na UI.

## ui/main.js

```javascript
export async function mount(el, ctx) {
  const { h } = ctx;
  try {
    const data = await ctx.api("/hello");
    el.replaceChildren(h("p", null, JSON.stringify(data)));
  } catch (err) {
    el.replaceChildren(ctx.errorView(err));
  }
}
```

`ctx.api(path)` ja prefixa `/api/m/<modulo>`. Para API do nucleo: `ctx.core("/api/modules/...")`.

Helpers em `/web/ui.js`: `h`, `fill`, `pill`, `modal`, `errorView`, `api`.

## Testar

1. `./easywork`
2. **Integracoes → Extensoes** → ligar o submodulo
3. `PYTHONPATH=server python3 -m unittest discover -s tests`

Para teste unitario de rota, subclasse `ServerTests` em `tests/test_core.py` com `FakeGh`.

## Fork e modulos proprios

- Modulos no repo: `modules/` (versionados com o fork).
- Estado local: `~/.easywork/state.json` (org, project, modulos ligados).
- No futuro pode existir `~/.easywork/modules` para modulos so seus sem conflitar com `git pull` — hoje tudo vai em `modules/` no fork.