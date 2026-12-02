from easywork.app import Route


def register(ctx):
    def ping(_req):
        return {"message": "pong", "module": ctx.module_id}

    return [Route("GET", "/ping", ping, "page")]