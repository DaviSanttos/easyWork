# Temas

A aba **Temas** (`/temas`) escolhe e personaliza o tema de toda a aplicacao. A escolha
fica salva em `~/.easywork/themes.json` e vale para as proximas execucoes. A extensao
nasce desligada: ligue em **Extensoes** para ver a aba e os atalhos do rodape.

## Onde fica cada coisa

| Arquivo | Papel |
|---|---|
| `modules/temas/manifest.json` | declara a extensao e a aba `/temas` |
| `modules/temas/backend.py` | catalogo, validacao e persistencia |
| `modules/temas/ui/themes/themes.json` | catalogo (fonte unica) |
| `modules/temas/ui/themes/<id>.css` | paleta de cada tema que nao e do nucleo |
| `modules/temas/ui/theme.js` | aplica o tema no `<html>` e fala com a API |
| `modules/temas/ui/global.js` | aplica o tema salvo no boot e o botao de recolher a sidebar |

## Adicionar um tema novo

1. Crie `modules/temas/ui/themes/<id>.css`. O `id` segue `[a-z][a-z0-9-]{1,40}` e o
   seletor raiz e `:root[data-theme="<id>"]`:

   ```css
   :root[data-theme="meu-tema"] {
     --bg: #101418;
     --panel: #161b22;
     --panel-2: #1c2430;
     --line: #2b3644;
     --text: #e6edf3;
     --muted: #8b98a9;
     --accent: #4cc2ff;
     --accent-soft: rgba(76, 194, 255, 0.16);
     --ok: #3ccf91;
     --ok-soft: rgba(60, 207, 145, 0.14);
     --warn: #f5a524;
     --warn-soft: rgba(245, 165, 36, 0.14);
     --bad: #f06a6a;
     --bad-soft: rgba(240, 106, 106, 0.14);
     --shadow: 0 1px 2px rgba(0, 0, 0, 0.4);
     --radius: 12px;
     color-scheme: dark;
   }
   ```

2. Adicione a entrada no `themes/themes.json`:

   ```json
   {
     "id": "meu-tema",
     "label": "Meu tema",
     "description": "Uma linha sobre a paleta.",
     "mode": "dark",
     "colors": ["#101418", "#161b22", "#e6edf3", "#4cc2ff"],
     "builtin": false
   }
   ```

   `colors` e `[fundo, painel, texto, acento]` e alimenta os previews da aba.
   `mode` e `dark` ou `light`. `builtin: true` so vale para `dark` e `light` do
   nucleo, que nao tem arquivo CSS.

3. O backend le o catalogo e os arquivos a cada requisicao. Atualize a pagina
   `/temas`; se o tema nao aparecer, confira o `id` e o nome do arquivo. O
   backend so aceita um tema com arquivo CSS existente; sem ele,
   `PUT /api/m/temas/theme` responde `400 invalid`.

## Regras de contraste

- Corpo de texto sobre `--bg` e `--panel` precisa de contraste confortavel; evite
  texto puro sobre `--accent`.
- O texto de botao primario usa contraste calculado contra `--accent`; escolha um
  acento que aceite texto claro ou escuro, nunca no meio sem contraste.
- Reuse `--ok`, `--warn` e `--bad` (e as versoes `-soft`) em vez de inventar cores
  por componente.
- Mantenha `--accent-soft` como o acento com transparencia (por volta de 0.14 a 0.2).

## O que nunca vai no CSS do tema

- Nomes de empresa, org, time ou path pessoal.
- Cores de status hardcoded em componentes; use as variaveis.
- `!important` para vencer o nucleo. Ajuste a variavel, nao o componente.
- Segredo, token, dado de producao ou texto privado em comentario.

## Acento personalizado

A aba permite sobrescrever `--accent` e `--accent-soft` com um hex `#rrggbb`. O
backend valida e guarda o valor; "Restaurar cor do tema" volta a usar a cor da
paleta do tema escolhido.
