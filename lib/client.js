window.__ModuleLoader__.load({
	id: "dsh-local-llm",
	factory(require) {
		const React = require("react");
		const h = React.createElement;

		/**
		 * Client half: a "🦙 llama" button near the composer that opens the
		 * config panel in the RIGHT side panel, using the `browser` tab type
		 * shipped by DSH.
		 *
		 * The panel is served by the HOST on a fixed local port (see `panelPort`
		 * in cordis.patch.yml), so the URL is stable. The DSH renderer's own
		 * origin (`dsh-app://app`) is NOT http(s) and would be rejected by the
		 * browser tab ("only HTTP and HTTPS addresses are supported").
		 */
		const PANEL_URL = "http://127.0.0.1:8792/dsh-local-llm/panel";

		function open(ctx) {
			try {
				const sidebar = ctx && ctx.sidebarRight;
				if (sidebar && typeof sidebar.openTab === "function") {
					sidebar.openTab("browser", { params: { url: PANEL_URL } });
					return;
				}
			} catch (e) {
				// The right panel refuses to open without a visible Session.
			}
			try { window.open(PANEL_URL, "_blank", "noopener"); } catch (e) { /* nothing more */ }
		}

		return {
			name: "dsh-local-llm-client",
			inject: ["slots", "sidebarRight"],

			apply(ctx) {
				const Button = () => h("button", {
					type: "button",
					title: "Configurer le modèle local (contexte, KV, vision, redémarrage)",
					onClick: () => open(ctx),
					style: {
						font: "inherit",
						fontSize: "12px",
						padding: "4px 8px",
						borderRadius: "6px",
						border: "1px solid currentColor",
						background: "transparent",
						color: "inherit",
						cursor: "pointer",
						opacity: "0.75"
					}
				}, "🦙 llama");

				ctx.slots.inject("conversation.composer.dock", () => ctx.slots.register({
					name: "conversation.composer.dock",
					id: "dsh-local-llm",
					order: 30
				}, Button));
			}
		};
	}
});
