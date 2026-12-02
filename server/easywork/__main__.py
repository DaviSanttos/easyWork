import os
import sys

from .app import Core, create_server


def main() -> int:
    port = int(os.environ.get("EASYWORK_PORT", "8787"))
    core = Core()
    srv = create_server(core, port)
    print(f"EasyWork em http://127.0.0.1:{srv.server_address[1]}  (Ctrl+C para sair)", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nencerrado")
    return 0


if __name__ == "__main__":
    sys.exit(main())
