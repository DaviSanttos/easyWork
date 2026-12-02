# Provedores de IA (`ai-providers`)

Extensao **sem aba no menu**. Ela expoe um servico compartilhado usado por outras extensoes
(hoje o `pr-review`) para falar com APIs compativeis com a OpenAI.

## Configurar

**Integracoes → Extensoes → Provedores de IA → Configurar**

| Campo | Exemplo | Observacao |
|---|---|---|
| `provider` | `deepseek` | `openai`, `deepseek`, `openrouter`, `groq` ou `custom` |
| `base_url` | `https://api.deepseek.com/v1` | vazio usa o preset do provedor; `custom` exige URL |
| `model` | `deepseek-chat` | nome do modelo no provedor |
| `api_key` | `sk-...` | campo secreto; vazio ao salvar mantem a chave atual |

Presets de `base_url`:

- `openai` → `https://api.openai.com/v1`
- `deepseek` → `https://api.deepseek.com/v1`
- `openrouter` → `https://openrouter.ai/api/v1`
- `groq` → `https://api.groq.com/openai/v1`

Alternativa sem gravar no disco: `EASYWORK_AI_KEY` tem precedencia sobre a chave salva.
A UI mostra "chave via ambiente" quando ela esta definida.

## Onde a chave fica (trade-off)

A chave digitada na UI fica em `~/.easywork/state.json`, criado com permissao `0600` e fora do
repositorio. Ela nunca e devolvida pela API (`GET /api/modules` so informa `has_value`) nem
aparece em log. O custo aceito e que qualquer processo do seu usuario que leia o arquivo pode
ver a chave; para evitar gravar no disco, use `EASYWORK_AI_KEY` no ambiente do servidor.

## Uso no `pr-review`

Em **Configurar** do `pr-review`, o campo `provider` aceita:

- `auto` (padrao): usa o provedor externo se estiver configurado; senao, cai no `claude`.
- `claude`: comportamento antigo, via `claude -p` com ferramentas de leitura.
- `ai-providers`: exige o provedor configurado; sem ele, erro `412 missing_provider`.

No modo externo o agente **nao tem ferramentas**: o EasyWork monta o prompt com a skill local,
titulo/descricao do PR e o diff (patches de `/pulls/{n}/files`, truncado em ~120k caracteres).
O resultado e parseado igual ao do `claude` (relatorio + bloco `easywork-rcs`).

## API do servico

```python
ai = ctx.services.get("ai")
ai.configured()   # bool: modelo + chave + URL
ai.label()        # ex.: "deepseek/deepseek-chat"
ai.chat(messages, timeout=600)  # -> (texto, custo_ou_None)
```

Rotas do submodulo `service` (teste e settings): `GET /api/m/ai-providers/provider`,
`PUT /api/m/ai-providers/provider`, `POST /api/m/ai-providers/test`.

## Limitacoes do MVP

- Sem streaming e sem tool use no provedor externo.
- Sem tabela de precos: `cost` fica vazio (o custo do `claude` continua vindo do CLI).
- Um provedor ativo por instalacao (config global).
