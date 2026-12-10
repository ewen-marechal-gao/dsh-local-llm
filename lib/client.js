window.__ModuleLoader__.load({
	id: "dsh-llama-server-auto-start",
	factory(require) {
		const React = require("react");
		const h = React.createElement;

		/**
		 * Client half: a "🦙 llama" button near the composer that opens the
		 * config panel (served by the host at /dsh-llama-server-auto-start/panel)
		 * in the RIGHT side panel, using the `browser` tab type shipped by DSH.
		 */
		const PANEL_PATH = "/dsh-llama-server-auto-start/panel";

		function open(ctx) {
			try {
				const sidebar = ctx && ctx.sidebarRight;
				if (sidebar && typeof sidebar.openTab === "function") {
					const origin = (typeof window !== "undefined" && window.location && window.location.origin) || "";
					sidebar.openTab("browser", { params: { url: origin + PANEL_PATH } });
					return;
				}
			} catch (e) {
				// The right panel refuses to open without a visible Session.
			}
			try { window.open(PANEL_PATH, "_blank", "noopener"); } catch (e) { /* nothing more */ }
		}

		return {
			name: "dsh-llama-server-auto-start-client",
			inject: ["slots", "sidebarRight"],

			apply(ctx) {
				const Button = () => h("button", {
					type: "button",
					title: "Configurer llama-server (contexte, KV, vision, redémarrage)",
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
					id: "dsh-llama-server-auto-start",
					order: 30
				}, Button));
			}
		};
	}
});
