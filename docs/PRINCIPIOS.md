# Principios do EasyWork

Documento de referencia para quem for usar, fazer fork ou contribuir.

## O que e

- App **local** (`127.0.0.1`): cockpit de dev com GitHub (board, reviews, etc.).
- **Nucleo** pequeno (Python stdlib + UI sem build) + **extensoes** em `modules/` (no codigo ainda chamamos de modulos).
- Quem roda escolhe org, project e o que liga em **Integracoes** na interface.

## Como o sistema deve ser

### Local e sem credencial no repo

- Login GitHub so via `gh auth` na maquina de quem usa.
- O EasyWork **nao** le, grava nem pede API token.
- Estado de uso fica em `~/.easywork/` (fora do git): modulos ligados, org, project, runs do agente.

### Leitura por padrao; escrita com confirmacao

- GitHub no nucleo: REST so `GET`; GraphQL so `query`.
- Unica escrita oficial hoje: review **pendente** (`ghwrite.py`), sempre com modal na UI.
- Extensoes nao devem criar atalhos que publiquem, aprovem ou mergem sem confirmacao explicita.

### Extensoes sao codigo de confianca

- `backend.py` roda no mesmo processo do servidor, com seus privilegios de usuario.
- `ui/main.js` roda na mesma pagina do app.
- Quem instala uma extensao deve poder ler o codigo antes de ligar (ver [SECURITY.md](../SECURITY.md)).

### Generico no codigo; especifico no estado local

| No repositorio (publico) | Na maquina do usuario (privado) |
|---|---|
| Logica, UI, testes com `acme` / `octocat` | `~/.easywork/state.json` |
| `default: ""` em org, project, etc. | Org e project escolhidos na primeira execucao |
| Skills e clones via env opcional | `EASYWORK_REPOS`, `EASYWORK_SKILLS` |
| Sem nomes de empresa ou cliente | Nome do time so na config local |

### Interface

- Menu lateral: telas das extensoes ligadas (Board, Reviews, …).
- Rodape: com a extensao **Temas** ligada, atalhos de icones para **Extensoes**, **Conexoes** e **Temas**; sem ela, o menu **Integracoes** e o botao **Alternar tema**.
- Sem `innerHTML` para dado vindo do GitHub; use `h()` / `md()` de `/web/ui.js`.

## Regra geral: nada privado no codigo

Antes de commitar ou abrir PR, confira:

- [ ] Nenhum nome de **empresa, org, time ou cliente** em codigo, manifest, testes ou README.
- [ ] Nenhum **token**, `.env`, dump de API ou resposta real de producao.
- [ ] Nenhum **path pessoal** (`/home/alguem`, `~/Work/repos/...` fixo no codigo).
- [ ] `default` de **config** vazio ou valor generico (ex.: `days: 30`), nunca org/project de alguem.
- [ ] Testes usam **dados ficticios** (`acme`, `octocat`, `Team Board`).
- [ ] Prompts de agente sem referencia a kit interno, skill proprietaria ou fluxo de uma empresa so.
- [ ] Screenshots no issue/PR sem dados sensiveis.

Se algo so faz sentido para voce, vai em **config local** ou numa extensao no seu fork, nao no nucleo compartilhado.

## Criar uma extensao

1. Leia [MODULES.md](MODULES.md) (manifest, `register(ctx)`, `mount(el, ctx)`).
2. Copie [module-template/](module-template/) para `modules/<id>/`.
3. Declare `github_scopes` e `cli` se precisar; a tela **Conexoes** mostra o que falta no `gh`.
4. Ligue em **Integracoes → Extensoes**; reinicie `./easywork` se mudou `backend.py`.
5. Adicione ou estenda testes em `tests/test_core.py` com `FakeGh`.

Convencoes:

- `id` da pasta = `id` no JSON.
- Submodulos com `requires` e `defaultOn` conservador (acoes sensiveis desligadas por padrao).
- Escrita no GitHub: justifique no PR e use confirmacao na UI.

## Contribuir

Fluxo e ambiente: [CONTRIBUTING.md](../CONTRIBUTING.md).  
Seguranca e modulos de terceiros: [SECURITY.md](../SECURITY.md).