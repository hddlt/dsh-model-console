/**
 * dsh-model-console — browser half.
 *
 * A settings section that lists every local model with one switch:
 * services get a process switch, and logical models hosted by a resident
 * service get an enabled/disabled switch that never starts another process.
 *
 * A process switch that is starting/stopping shows a half-open knob and cannot
 * be clicked again until the host's probe agrees with the requested state.
 */
window.__ModuleLoader__.load({
	id: "dsh-model-console",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		var React = require("react");
		var h = React.createElement;
		var useState = React.useState, useEffect = React.useEffect, useCallback = React.useCallback;

		// ---- styles -------------------------------------------------------

		var style = {
			section: {
				maxWidth: 760,
				display: "flex",
				flexDirection: "column",
				gap: 14,
				color: "var(--dsw-alias-label-primary)",
			},
			title: { margin: 0, fontSize: 16, fontWeight: 500, lineHeight: "24px" },
			intro: {
				margin: 0,
				fontSize: 13,
				lineHeight: "20px",
				color: "var(--dsw-alias-label-tertiary)",
			},
			groupTitle: {
				margin: "6px 0 0",
				fontSize: 12,
				fontWeight: 600,
				letterSpacing: "0.04em",
				color: "var(--dsw-alias-label-secondary)",
			},
			list: { margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 8 },
			row: {
				display: "flex",
				alignItems: "center",
				gap: 10,
				padding: "10px 12px",
				borderRadius: 12,
				border: "0.5px solid var(--dsw-alias-settings-card-stroke)",
				background: "var(--dsw-alias-settings-card-fill)",
			},
			dot: { flex: "none", width: 8, height: 8, borderRadius: "50%" },
			dotOn: { background: "var(--dsw-alias-state-success-primary)" },
			dotOff: { background: "var(--dsw-alias-label-dimmed)" },
			dotPending: { background: "var(--dsw-alias-state-warn-label, #d9a300)" },
			identity: { minWidth: 0, display: "flex", flexDirection: "column", gap: 2, flex: 1 },
			name: { fontSize: 14, fontWeight: 500, lineHeight: "20px" },
			note: { fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-label-tertiary)" },
			notePending: { fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-state-warn-label, #d9a300)" },
			endpoint: {
				flex: "none",
				fontSize: 12,
				fontFamily: "var(--ds-font-family-code, monospace)",
				color: "var(--dsw-alias-label-tertiary)",
			},
			sw: {
				flex: "none",
				position: "relative",
				width: 42,
				height: 24,
				padding: 2,
				borderRadius: 999,
				border: "none",
				cursor: "pointer",
				transition: "background 0.15s",
			},
			swOn: { background: "var(--dsw-alias-state-business-primary)" },
			swOff: { background: "var(--dsw-alias-border-l3)" },
			swPending: { background: "var(--dsw-alias-border-l3)", cursor: "default" },
			knob: {
				display: "block",
				width: 20,
				height: 20,
				borderRadius: "50%",
				background: "#fff",
				transition: "transform 0.18s",
			},
			knobOn: { transform: "translateX(18px)" },
			knobOff: { transform: "translateX(0px)" },
			// Half-open: parked in the middle, never clickable.
			knobPending: { transform: "translateX(9px)", opacity: 0.55 },
			swDisabled: { opacity: 0.45, cursor: "default" },
			error: { margin: 0, fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-state-error-primary)" },
			hint: { margin: 0, fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-label-tertiary)" },
		};

		// ---- helpers ------------------------------------------------------

		function getJson(path) {
			return fetch(path, { headers: { "cache-control": "no-cache" } }).then(function (r) { return r.json(); });
		}

		function postJson(path, body) {
			return fetch(path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}).then(function (r) { return r.json(); });
		}

		function anyPending(next) {
			var services = (next && next.services) || {};
			return Object.keys(services).some(function (id) { return services[id].pending !== null; });
		}

		function Switch(props) {
			var pending = props.pending === true || props.pending === false;
			var on = props.on === true;
			var disabled = pending || props.disabled === true;
			var label = pending
				? (props.pending ? "正在启动，请稍候" : "正在停止，请稍候")
				: (on ? "已开启，点击关闭" : "已关闭，点击开启");
			var bg = pending ? style.swPending : (on ? style.swOn : style.swOff);
			var knob = pending ? style.knobPending : (on ? style.knobOn : style.knobOff);
			return h("button", {
				type: "button",
				role: "switch",
				"aria-checked": pending ? "mixed" : (on ? "true" : "false"),
				"aria-label": label,
				title: label,
				disabled: disabled,
				onClick: disabled ? undefined : props.onClick,
				style: Object.assign({}, style.sw, bg,
					props.disabled === true && !pending ? style.swDisabled : null),
			}, h("span", { style: Object.assign({}, style.knob, knob) }));
		}

		function Row(props) {
			var pending = props.pending === true || props.pending === false;
			var note = pending
				? (props.pending ? "启动中…" : "停止中…")
				: props.note;
			return h("li", { style: style.row },
				h("span", {
					style: Object.assign({}, style.dot,
						pending ? style.dotPending : (props.on ? style.dotOn : style.dotOff)),
					"aria-hidden": "true",
				}),
				h("span", { style: style.identity },
					h("span", { style: style.name }, props.label),
					note ? h("span", { style: pending ? style.notePending : style.note }, note) : null,
				),
				props.endpoint ? h("span", { style: style.endpoint }, props.endpoint) : null,
				h(Switch, { on: props.on, pending: pending || null, disabled: props.disabled, onClick: props.onClick }),
			);
		}

		// ---- section ------------------------------------------------------

		function ModelConsoleSection() {
			var [snap, setSnap] = useState(null);
			var [error, setError] = useState(null);
			var [busyKey, setBusyKey] = useState(null);

			useEffect(function () {
				var alive = true;
				var timer = null;
				var delay = 4000;

				var tick = function () {
					getJson("/model-console/status")
						.then(function (next) {
							if (!alive) return;
							setSnap(next);
							setError(null);
							delay = anyPending(next) ? 900 : 4000;
						})
						.catch(function (err) {
							if (alive) setError(String((err && err.message) || err));
						})
						.then(function () {
							if (alive) timer = setTimeout(tick, delay);
						});
				};

				tick();
				return function () {
					alive = false;
					if (timer) clearTimeout(timer);
				};
			}, []);

			var act = useCallback(function (kind, id, on) {
				var key = kind + ":" + id;
				setBusyKey(key);
				setError(null);
				var request = kind === "service"
					? postJson("/model-console/service", { service: id, on: on })
					: postJson("/model-console/toggle", { model: id, on: on });
				request.then(function (res) {
					if (res && res.ok) setSnap(res);
					else setError((res && res.error) || "操作失败");
				}).catch(function (err) {
					setError(String((err && err.message) || err));
				}).then(function () {
					setBusyKey(null);
				});
			}, []);

			if (!snap) {
				return h("section", { style: style.section },
					h("h3", { style: style.title }, "本机模型"),
					error ? h("p", { style: style.error }, error) : h("p", { style: style.hint }, "读取状态…"),
				);
			}

			var services = snap.services || {};
			var models = snap.models || [];
			var serviceIds = Object.keys(services);
			var idleMinutes = Math.max(1, Math.round((snap.idleUnloadMs || 900000) / 60000));

			return h("section", { style: style.section },
				h("h3", { style: style.title }, "本机模型"),
				h("p", { style: style.intro },
					"每个模型一个开关。服务默认冷启动：第一次调用自动拉起，空闲 " + idleMinutes +
					" 分钟后自动停止并释放显存。带队列看门狗的服务同样受管：按需自动启动，队列空满 " + idleMinutes +
					" 分钟后自动停止。",
				),

				h("p", { style: style.groupTitle }, "服务"),
				h("ul", { style: style.list },
					serviceIds.map(function (id) {
						var svc = services[id];
						var note = svc.running ? "运行中" : "已停止";
						if (svc.auto === true) {
							var idle = svc.idle || {};
							if (!svc.running) {
								note = svc.queue ? "已停止 · 按需自动启动" : "已停止 · 调用时自动启动";
							} else if (idle.inflight > 0) {
								note = "运行中 · 使用中";
							} else if (idle.unloadAt) {
								var mins = Math.max(1, Math.round((idle.unloadAt - Date.now()) / 60000));
								note = "运行中 · 空闲，" + mins + " 分钟后自动卸载";
							} else {
								note = "运行中 · 空闲计时中";
							}
						}
						return h(Row, {
							key: id,
							label: svc.label,
							endpoint: svc.endpoint,
							on: svc.running === true,
							pending: svc.pending,
							disabled: busyKey === "service:" + id,
							note: note,
							onClick: function () {
								if (svc.pending !== null) return;
								act("service", id, !svc.running);
							},
						});
					}),
				),

				h("p", { style: style.groupTitle }, "模型"),
				h("ul", { style: style.list },
					models.map(function (m) {
						var isLogical = m.kind === "logical";
						var svc = services[m.service] || {};
						var pending = isLogical ? null : svc.pending;
						var note = m.note || "";
						if (isLogical) note += m.serviceRunning ? " · 宿主服务运行中" : " · 宿主服务未运行";
						return h(Row, {
							key: m.id,
							label: m.label,
							note: note,
							on: m.enabled === true,
							pending: pending,
							disabled: busyKey === "model:" + m.id,
							onClick: function () {
								if (pending !== null) return;
								act("model", m.id, !m.enabled);
							},
						});
					}),
				),

				error ? h("p", { style: style.error }, error) : null,
				h("p", { style: style.hint },
					"逻辑模型开关状态存在 ~/.dsh/model-console/state.json；启用中的模型可通过 GET /model-console/catalog 取到。手动关闭的服务会在下一次调用时被重新拉起；冷启动与空闲卸载的记录写在 ~/.dsh/logs/model-console.log。",
				),
			);
		}

		var inject = ["slots"];
		function apply(ctx) {
			ctx.slots.inject("settings.section", function () {
				return ctx.slots.register(
					{
						name: "settings.section",
						id: "model-console",
						order: 21,
						label: function () { return "本机模型"; },
						inject: function () { return {}; },
					},
					ModelConsoleSection,
				);
			});
		}
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
