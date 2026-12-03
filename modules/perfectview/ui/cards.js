// Card View: renderiza a lista vertical de cards do board.
// Recebe os helpers do board para manter exatamente as colunas/valores da tabela.

import { labelChip } from "/web/ui.js";

const STATUS_COLORS = {
  BLUE: "#4c8dff",
  GREEN: "#23a55a",
  YELLOW: "#f0b232",
  ORANGE: "#f5a524",
  RED: "#f23f43",
  PINK: "#eb459e",
  PURPLE: "#a78bfa",
  GRAY: "#949ba4",
};

export function renderCards({ h, rows, columns, valueFor }) {
  const fields = columns.filter((c) => c.type !== "TITLE");
  return h("div", { class: "board-cards" }, rows.map((it) => {
    const accent = STATUS_COLORS[it.status_color] || "#5865f2";
    return h("article", {
      class: "board-card",
      style: `--card-accent: ${accent}; --card-soft: ${accent}26`,
    },
      h("div", { class: "board-card-top" },
        h("span", { class: "board-card-ref" },
          `${it.repo || "rascunho"}${it.number ? `#${it.number}` : ""}`),
        h("span", { class: `board-card-state ${it.state === "closed" ? "closed" : "open"}` },
          it.state === "closed" ? "Fechada" : "Aberta")),
      it.url
        ? h("a", {
            class: "board-card-title",
            href: it.url,
            target: "_blank",
            rel: "noopener",
            title: it.title,
          }, it.title)
        : h("div", { class: "board-card-title" }, it.title),
      it.labels.length ? h("div", { class: "board-card-labels" },
        ...it.labels.map((l) => labelChip(l, it.label_colors?.[l]))) : null,
      fields.length ? h("div", { class: "board-fields" }, fields.map((c) => h("div", { class: "board-field" },
        h("span", { class: "board-field-label" }, c.name),
        h("div", { class: "board-field-value" }, valueFor(c, it))))) : null);
  }));
}
