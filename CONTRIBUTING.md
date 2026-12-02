# Contribuindo

Obrigado por considerar contribuir com o EasyWork.

## Antes de comecar

- Leia [docs/PRINCIPIOS.md](docs/PRINCIPIOS.md) (regras do sistema e checklist **nada privado no codigo**).
- Leia [docs/MODULES.md](docs/MODULES.md) se for criar extensao.
- Nao inclua nomes de empresa, organizacao, tokens, paths pessoais ou dados de clientes no codigo ou nos testes. Use nomes ficticios (`acme`, `octocat`).
- O login do GitHub fica no `gh` da maquina de quem roda o app; nao adicione armazenamento de API key.

## Ambiente

Requisitos:

- Python 3.10+
- [GitHub CLI](https://cli.github.com/) (`gh auth login`)
- Opcional: [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (`claude` no PATH) para o modulo `pr-review`

```bash
git clone <seu-fork>
cd easywork
./easywork                    # http://127.0.0.1:8787
PYTHONPATH=server python3 -m unittest discover -s tests
```

Variaveis uteis:

| Variavel | Efeito |
|---|---|
| `EASYWORK_PORT` | porta (padrao 8787) |
| `EASYWORK_HOME` | pasta de estado (padrao `~/.easywork`) |
| `EASYWORK_REPOS` | pasta com clones locais (opcional, modulo review) |
| `EASYWORK_SKILLS` | pasta com skills do agente (padrao `~/.claude/skills`) |
| `EASYWORK_CLAUDE` | caminho do binario `claude` (testes usam `fake_claude.py`) |

## Fluxo

1. Abra um issue para mudancas grandes (novo modulo, API nova, mudanca de seguranca).
2. Crie um branch a partir de `main`.
3. Faca commits pequenos e claros.
4. Rode os testes (todos devem passar).
5. Abra um Pull Request descrevendo o **porque** e como testou.

## Estilo de codigo

- Python: stdlib no servidor; sem dependencias externas no nucleo.
- Frontend: ES modules, sem build; **nunca** `innerHTML` com dado do GitHub.
- Comentarios: so onde a intencao nao for obvia (regras de seguranca, API do GitHub).
- Testes: `FakeGh` e `fake_claude.py`; nao dependem de rede.

## Novos modulos

1. Pasta `modules/<id>/` com `manifest.json`, `backend.py` e opcionalmente `ui/main.js`.
2. `id` da pasta = `id` no manifest; `submodules` com `requires` e `defaultOn`.
3. Declare `github_scopes` se usar a API; a UI em **Integracoes → Conexoes** mostra o que falta.
4. Documente no PR o que o modulo faz e quais acoes no GitHub (se houver escrita, justifique e use confirmacao).

Template minimo: [docs/module-template/](docs/module-template/).

## O que nao entra no repo

- Tokens, `.env` com segredos, dumps de API de producao.
- Config pessoal (`state.json`, numeros de Project, org especifica como padrao no manifest).
- Codigo copiado de ambiente interno de empresa.