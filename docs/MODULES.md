# Extensoes (modulos)

Na interface: **Extensoes** (atalho de icone no rodape quando a extensao **Temas** esta ligada; sem ela, o rodape mantem o menu **Integracoes** e o botao **Alternar tema**). No codigo: pasta `modules/<id>/`. Ver tambem [PRINCIPIOS.md](PRINCIPIOS.md).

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
    { "key": "limite", "label": "Limite", "type": "number", "default": 30 },
    { "key": "cor", "label": "Cor", "type": "color", "default": "#e6edf3" },
    { "key": "ativo", "label": "Ativo", "type": "boolean", "default": true }
  ],
  "backend": "backend.py",
  "global": "ui/global.js",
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
- `nav.path` vira rota SPA; `group` agrupa o menu lateral. Cada submodulo pode ter o proprio
  `nav` (`label`, `path`, `group`), entao um modulo pode adicionar uma ou mais abas ao menu.
- `global`: script ES module carregado no boot **somente quando o modulo esta ligado** (ex.: cursor do site inteiro). E util para extensoes sem `nav`.
- `config.type`: `number`, `boolean`, `color`, `list` (texto separado por virgula) ou texto. `secret: true` (com `type: "password"`) guarda a chave localmente e nunca devolve o valor para a UI.
- Modulos sem `backend.py` funcionam como extensoes de recurso: o board consulta `ctx.units` e liga o comportamento correspondente.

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

## Extensoes de recurso (sem tela propria)

Nem toda extensao precisa de `nav` ou `backend.py`. O pacote `perfectview` e um exemplo: seus submodulos `cache`, `priority`, `sort`, `cards`, `order` e `search` existem so para ligar/desligar recursos dentro do board:

- O manifest declara submodulos (`cards`, `sort`, ...) sem `nav` dentro de um pacote.
- O modulo consumidor recebe `ctx.units` no `mount()` e verifica `ctx.units.has("perfectview.cards")`.
- Se o recurso precisar de JS/CSS extra, o consumidor importa `/modules/<id>/ui/...` apenas quando a unidade esta ligada.
- Assim a extensao aparece em **Integracoes → Extensoes**, pode ser ligada/desligada e continua isolada em `modules/<id>/`.

## Abas proprias (exemplos)

Modulos com `nav` ganham uma aba propria no menu lateral e uma rota SPA. O `backend.py`
correspondente expoe so leitura; a UI monta a tela no `mount()`.

- `my-prs` — submodulo `list` com `nav: { "label": "Meus PRs", "path": "/my-prs", "group": "Revisoes" }`.
  O backend serve `GET /prs` (somente leitura) e a UI separa os pull requests em abertos,
  drafts, mergeados e fechados.
- `daily` — submodulo `daily` com `nav: { "label": "Daily", "path": "/daily", "group": "Dia a dia" }`.
  A UI escreve a daily em secoes (ontem, hoje, impedimento), adiciona linhas e copia tudo;
  o backend serve `GET /search` (somente leitura) para referenciar issues com `@`. Org e repo
  sao opcionais em `config` e ficam vazios por padrao.
- `canvas` — submodulo `board` (desligado por padrao) com `nav: { "label": "Canvas", "path": "/canvas", "group": "Anotacoes" }`.
  A UI mantem um quadro livre (notas, textos, kanban, planilhas e desenho) e o backend grava um JSON
  por canvas em `~/.easywork/canvas/`, validando e normalizando o documento antes de salvar.
  Tipos de elemento: `note`, `text`, `kanban`, `sheet`, `frame`, `draw` (traco livre:
  `data.points` com ate 5000 pontos `[x, y]` ou `[x, y, pressao]` relativos a caixa) e `shape`
  (`data.kind` em `rect|ellipse|diamond|line|arrow`; linha/seta guardam 2 pontos). Tracos e formas
  tem `size` (`s|m|l|xl`), `dash` (`solid|dashed|dotted`), `opacity` (0.1 a 1) e, nas formas
  fechadas, `fill` (`none|semi|solid`); a caixa vai de 1 a 20000. Ate 1000 elementos por canvas.

## Testar

1. `./easywork`
2. **Extensoes** (icone no rodape com Temas ligado, ou menu **Integracoes** sem ele) → ligar o submodulo
3. `PYTHONPATH=server python3 -m unittest discover -s tests`

Para teste unitario de rota, subclasse `ServerTests` em `tests/test_core.py` com `FakeGh`.

## Fork e modulos proprios

- Modulos no repo: `modules/` (versionados com o fork).
- Estado local: `~/.easywork/state.json` (org, project, modulos ligados).
- No futuro pode existir `~/.easywork/modules` para modulos so seus sem conflitar com `git pull` — hoje tudo vai em `modules/` no fork.