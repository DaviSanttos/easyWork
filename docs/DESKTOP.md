# Aplicativo desktop

O EasyWork pode rodar como aplicativo, sem abrir o navegador e sem instalar
Python na maquina de quem usa. A interface e **exatamente a mesma**: o
executavel sobe o servidor local em `127.0.0.1` e abre a UI numa janela
nativa.

## Como funciona

```
EasyWork(.exe)
  └─ sobe o servidor HTTP local (mesmo Core/create_server)
  └─ abre a janela em http://127.0.0.1:<porta>
       ├─ pywebview: WebView2 (Windows) / QtWebEngine (Linux)
       └─ fallback: janela --app do Chrome/Edge
```

- `desktop.py` e o inicializador (tambem aceita `--browser`, `--no-window`,
  `--selftest` e `--port`).
- `easywork.spec` empacota o launcher + `server/`, `web/` e `modules/` com
  PyInstaller (modo onedir).
- `.github/workflows/desktop.yml` gera os dois pacotes no GitHub Actions.

Como a UI continua sendo servida pelo mesmo servidor, **nada muda** em
funcionamento, tema ou extensoes.

## Rodar direto do codigo

```bash
pip install -r requirements-desktop.txt
python desktop.py
```

Sem `pywebview` (ou sem ambiente grafico), ele cai automaticamente para uma
janela do Chrome/Edge em modo aplicativo.

## Gerar o executavel

```bash
pip install -r requirements-desktop.txt
python -m PyInstaller easywork.spec --noconfirm --clean
./dist/EasyWork/EasyWork --selftest      # Windows: dist\EasyWork\EasyWork.exe
```

No Linux, `requirements-desktop.txt` traz o PySide6 e o pacote sai
autocontido. Para o build leve (sem Qt, usando o navegador em modo app):

```bash
pip install pywebview pyinstaller
python -m PyInstaller easywork.spec --noconfirm --clean
```

Saida: `dist/EasyWork/` (onedir). Para distribuir, compacte a pasta inteira.
O selftest sobe o servidor, valida `/`, `/api/modules` e `/web/core.js` e sai.

## Baixar do GitHub Actions

O workflow **desktop** versiona e publica sozinho:

- **Cada push na `main`** (merge de PR) gera a proxima versao de patch e
  publica um Release: `v0.1.1`, `v0.1.2`, `v0.1.3`...
- **Major/minor sao alterados por uma pessoa**: envie uma tag manual, por
  exemplo `git tag v4.2.0 && git push origin v4.2.0`. O Release `v4.2.0` e
  criado e o proximo push na `main` vira `v4.2.1`.
- **PRs** rodam build + selftest e deixam os zips como artifacts do run, sem
  criar Release.
- **Run workflow** manual na `main` tambem publica a proxima versao.

Cada Release recebe:

- `EasyWork-windows-x64.zip`
- `EasyWork-linux-x64.zip`

Basta descompactar e executar `EasyWork` (Windows: `EasyWork.exe`).
Os pacotes sao **portateis**: nao instalam nada no sistema.

- Windows: ~13 MB, janela nativa via WebView2 (Edge ja vem no sistema).
- Linux: ~400 MB, janela nativa com QtWebEngine embutido (nada de Python
  ou Qt instalado na maquina).

Se preferir um pacote Linux bem menor (~25 MB), gere **sem PySide6**: o app
passa a abrir numa janela do Chrome/Edge/Brave em modo aplicativo.

## Onde ficam os dados

Nada fica dentro da pasta do executavel. O estado continua em
`~/.easywork` (no Windows, `C:\Users\<voce>\.easywork`):

- `state.json`, configuracoes e segredos;
- `daily/`, `terminals/` e demais dados das extensoes;
- `desktop.log` com o log do launcher;
- `browser-profile/` usado apenas no fallback do navegador.

## Plataformas

**Windows** — usa o WebView2 (Edge), ja presente no Windows 10/11. O
executavel nao e assinado, entao o SmartScreen pode pedir "Mais informacoes >
Executar assim mesmo" na primeira abertura.

**Linux** — usa QtWebEngine (PySide6) embutido no pacote. Bibliotecas comuns
de desktop (`libgl1`, `libegl1`, `libxkbcommon-x11-0`, `libnss3`) precisam
existir no sistema; a maioria das distribuicoes ja traz.

## Problemas comuns

| Sintoma | O que fazer |
|---|---|
| Nada abre | veja `~/.easywork/desktop.log` |
| Janela nativa falha | rode com `--browser` para usar Chrome/Edge |
| Porta 8787 ocupada | o app escolhe uma porta livre automaticamente |
| Quero so o servidor | `EasyWork --no-window` |
| Validar o build | `EasyWork --selftest` |

## Proximos passos

- Assinatura de codigo (Windows/macOS) para remover avisos do sistema.
- Instaladores nativos (MSI/AppImage) reaproveitando o mesmo build.
- macOS (`.app`) e auto-update.
