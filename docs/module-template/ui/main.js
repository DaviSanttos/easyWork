export async function mount(el, ctx) {
  const { h } = ctx;
  try {
    const data = await ctx.api("/ping");
    el.replaceChildren(
      h("header", { class: "page-head" }, h("h1", null, "Hello")),
      h("section", { class: "card" }, h("pre", null, JSON.stringify(data, null, 2))),
    );
  } catch (err) {
    el.replaceChildren(ctx.errorView(err));
  }
}