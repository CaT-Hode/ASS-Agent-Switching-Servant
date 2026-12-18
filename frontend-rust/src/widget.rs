use std::{cell::RefCell, collections::BTreeMap, fmt::Write, rc::Rc};

use js_sys::Reflect;
use serde::Deserialize;
use wasm_bindgen::{JsCast, closure::Closure, prelude::*};
use web_sys::{
    Document, Element, Event, EventTarget, FocusOptions, HtmlElement, KeyboardEvent, MouseEvent,
    PointerEvent, Window,
};

#[wasm_bindgen]
extern "C" {
    pub type WidgetPlatform;

    #[wasm_bindgen(method)]
    fn geometry(this: &WidgetPlatform, radius: f64, columns: JsValue, widths: JsValue) -> JsValue;
    #[wasm_bindgen(method, js_name = clientName)]
    fn client_name(this: &WidgetPlatform, id: &str) -> String;
    #[wasm_bindgen(method)]
    fn compact(this: &WidgetPlatform, value: f64) -> String;
    #[wasm_bindgen(method, js_name = tokenCount)]
    fn token_count(this: &WidgetPlatform, value: f64) -> String;
    #[wasm_bindgen(method)]
    fn fixed(this: &WidgetPlatform, value: f64, digits: u8) -> String;
    #[wasm_bindgen(method)]
    fn date(this: &WidgetPlatform, value: &str) -> String;
    #[wasm_bindgen(method, js_name = quotaPeriod)]
    fn quota_period(this: &WidgetPlatform, period: &str, label: &str) -> String;
    #[wasm_bindgen(method, js_name = watchQuota)]
    fn watch_quota(this: &WidgetPlatform, node: &HtmlElement);
    #[wasm_bindgen(method, js_name = unwatchQuota)]
    fn unwatch_quota(this: &WidgetPlatform, node: &HtmlElement);
    #[wasm_bindgen(method, js_name = animateRow)]
    fn animate_row(this: &WidgetPlatform, node: &HtmlElement, exiting: bool, entered: bool);
    #[wasm_bindgen(method, js_name = cancelRow)]
    fn cancel_row(this: &WidgetPlatform, node: &HtmlElement);
    #[wasm_bindgen(method, js_name = animatePanel)]
    fn animate_panel(this: &WidgetPlatform, node: &HtmlElement, growing: bool);
    #[wasm_bindgen(method, js_name = cancelPanel)]
    fn cancel_panel(this: &WidgetPlatform, node: &HtmlElement);
    #[wasm_bindgen(method, js_name = showPopover)]
    fn show_popover(this: &WidgetPlatform, node: &HtmlElement);
    #[wasm_bindgen(method)]
    fn layout(this: &WidgetPlatform, count: usize);
    #[wasm_bindgen(method)]
    fn drag(this: &WidgetPlatform, active: bool);
    #[wasm_bindgen(method)]
    fn hide(this: &WidgetPlatform);
}

const EMPTY: &str = "—";
const SURFACE: &str = r#"<span class="widget-error" hidden>!</span>
<div class="widget-requests" aria-live="off"><div class="widget-idle" aria-label="等待请求"><i></i><i></i><i></i></div></div>
<div class="widget-usage" hidden></div>
<div class="widget-footer">
  <div class="widget-heatmap" role="group" aria-label="今日 Token，二十四个小时时段"></div>
  <div class="widget-heat-tooltip" role="tooltip" id="heat-tooltip" hidden></div>
</div>
<div class="widget-quota-list"></div>
<div class="widget-request-tooltip" role="tooltip" id="request-tooltip" hidden>
  <strong></strong><span class="widget-tooltip-source"></span><span></span><span></span><span class="widget-tooltip-error"></span>
</div>"#;
const REQUEST: &str = r#"<i class="widget-row-material" aria-hidden="true"></i>
<span class="widget-model"></span><span class="widget-provider"></span><span class="widget-harness"></span>
<span class="widget-tps"><span></span><sup aria-hidden="true" hidden>*</sup></span>
<span class="widget-cache"></span><span class="widget-duration"></span>"#;
const MENU: &str = r#"<button type="button" role="menuitem">
<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
     stroke-linecap="round" aria-hidden="true" focusable="false" class="lucide lucide-x ass-icon">
<path d="m6 6 12 12M18 6 6 18"></path></svg>关闭悬浮窗</button>"#;

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
struct Row {
    id: String,
    model: String,
    raw_model: String,
    client: Option<String>,
    provider: String,
    phase: Option<String>,
    in_progress: bool,
    ok: Option<bool>,
    ms: Option<f64>,
    tps: Option<f64>,
    end_to_end_tps: Option<f64>,
    cache: Option<f64>,
    input: Option<f64>,
    output: Option<f64>,
    error: Option<String>,
    estimated: bool,
    short_sample: bool,
}

#[derive(Clone, Deserialize, PartialEq)]
struct HeatCell {
    hour: u8,
    level: u8,
    future: bool,
    current: bool,
    tokens: f64,
    input: f64,
    output: f64,
}

#[derive(Deserialize)]
struct Heat {
    cells: Vec<HeatCell>,
}

#[derive(Deserialize, PartialEq)]
struct Summary {
    total: f64,
    input: f64,
    output: f64,
}

#[derive(Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
struct QuotaBar {
    period: Option<String>,
    label: String,
    remaining_percent: Option<f64>,
    resets_at: Option<String>,
}

#[derive(Deserialize, PartialEq)]
#[serde(default)]
struct Columns {
    provider: bool,
    harness: bool,
    throughput: bool,
    cache: bool,
    duration: bool,
}

impl Default for Columns {
    fn default() -> Self {
        Self {
            provider: true,
            harness: false,
            throughput: true,
            cache: true,
            duration: true,
        }
    }
}

#[derive(Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
struct Settings {
    radius: f64,
    columns: Columns,
    column_widths: BTreeMap<String, f64>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            radius: 48.,
            columns: Columns::default(),
            column_widths: BTreeMap::new(),
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Appearance {
    theme: String,
    glass: bool,
}

#[derive(Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Frame {
    rows: Vec<Row>,
    heat: Option<Heat>,
    usage_summary: Option<Summary>,
    quota_bars: Vec<QuotaBar>,
    show_heatmap: bool,
    show_usage: bool,
    error: String,
    #[serde(flatten)]
    settings: Settings,
    #[serde(flatten)]
    appearance: Appearance,
}

impl Default for Frame {
    fn default() -> Self {
        Self {
            rows: Vec::new(),
            heat: None,
            usage_summary: None,
            quota_bars: Vec::new(),
            show_heatmap: true,
            show_usage: false,
            error: String::new(),
            settings: Settings::default(),
            appearance: Appearance::default(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Geometry {
    padding: String,
    heat_radius: f64,
    inline_padding: f64,
    tracks: String,
    row_height: f64,
    usage_height: f64,
    quota_height: f64,
}

fn create(doc: &Document, tag: &str, class: &str) -> HtmlElement {
    let element: HtmlElement = doc
        .create_element(tag)
        .expect("create widget element")
        .unchecked_into();
    element.set_class_name(class);
    element
}

fn find(root: &HtmlElement, selector: &str) -> HtmlElement {
    root.query_selector(selector)
        .expect("widget selector")
        .expect("widget element")
        .unchecked_into()
}

fn add(parent: &HtmlElement, child: &HtmlElement) {
    parent.append_child(child).expect("attach widget element");
}

fn attr(element: &HtmlElement, name: &str, value: &str) {
    element
        .set_attribute(name, value)
        .expect("widget attribute");
}

fn toggle(element: &HtmlElement, name: &str, enabled: bool) {
    if enabled {
        attr(element, name, "true");
    } else {
        let _ = element.remove_attribute(name);
    }
}

fn style(element: &HtmlElement, name: &str, value: &str) {
    element
        .style()
        .set_property(name, value)
        .expect("widget style");
}

fn focus(element: &HtmlElement) {
    let options = FocusOptions::new();
    options.set_prevent_scroll(true);
    let _ = element.focus_with_options(&options);
}

// Provider and model names can originate outside ASS. Escape every dynamic value placed in a template.
fn escape(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            _ => escaped.push(character),
        }
    }
    escaped
}

fn metric(value: Option<f64>) -> String {
    value.map_or_else(|| EMPTY.into(), |number| number.to_string())
}

fn update_text(element: &Element, value: &str) {
    if element.text_content().as_deref() != Some(value) {
        element.set_text_content(Some(value));
    }
}

impl Row {
    fn duration(&self) -> String {
        self.ms
            .filter(|ms| ms.is_finite() && *ms >= 0.)
            .map_or_else(|| EMPTY.into(), |ms| format!("{}s", (ms / 1000.).floor()))
    }

    fn speed(&self, platform: &WidgetPlatform) -> String {
        let (prefix, rate) = if let Some(value) = self.tps {
            ("", value)
        } else if let Some(value) = self.end_to_end_tps {
            ("~", value)
        } else {
            return EMPTY.into();
        };
        let number = if rate >= 1000. {
            platform.compact(rate)
        } else {
            platform.fixed(rate, u8::from(rate < 100.))
        };
        format!("{prefix}{number}/s")
    }

    fn tooltip(&self, platform: &WidgetPlatform) -> [String; 5] {
        let kind = if self.tps.is_none() && self.end_to_end_tps.is_some() {
            "全程吞吐"
        } else if self.estimated {
            "估算可见输出"
        } else {
            "可见输出"
        };
        let sample = if self.short_sample {
            "（短样本，不计入汇总）"
        } else {
            ""
        };
        let cache = self.cache.map_or_else(
            || EMPTY.into(),
            |value| format!("{}%", platform.fixed(value, 1)),
        );
        [
            self.raw_model.clone(),
            format!(
                "{} · {}",
                self.provider,
                platform.client_name(self.client.as_deref().unwrap_or_default())
            ),
            format!(
                "{kind} {}{sample} · {}",
                self.speed(platform),
                self.duration()
            ),
            format!(
                "输入 {} · 输出 {} · 缓存 {cache}",
                metric(self.input),
                metric(self.output)
            ),
            self.error.clone().unwrap_or_default(),
        ]
    }

    fn render(&self, request: &HtmlElement, columns: &Columns, platform: &WidgetPlatform) {
        let (phase, state) = if self.in_progress {
            if self.phase.as_deref() == Some("streaming") {
                ("output", "输出中")
            } else {
                ("waiting", "等待中")
            }
        } else if self.ok == Some(false) {
            ("failed", "失败")
        } else {
            ("complete", "完成")
        };
        let harness = if columns.harness {
            platform.client_name(self.client.as_deref().unwrap_or_default())
        } else {
            String::new()
        };
        let harness_label = if columns.harness {
            format!(" · {harness}")
        } else {
            String::new()
        };
        attr(request, "data-phase", phase);
        attr(
            request,
            "aria-label",
            &format!("{}{harness_label} · {state}", self.model),
        );
        // Keep each cell in place while live metrics change underneath the pointer.
        let cell = |selector, visible| {
            let element = find(request, selector);
            if element.hidden() == visible {
                element.set_hidden(!visible);
            }
            element
        };
        update_text(&cell(".widget-model", true), &self.model);
        update_text(&cell(".widget-provider", columns.provider), &self.provider);
        update_text(&cell(".widget-harness", columns.harness), &harness);
        let throughput = cell(".widget-tps", columns.throughput);
        if columns.throughput {
            let speed = self.speed(platform);
            if self.tps.is_none() && self.end_to_end_tps.is_some() {
                attr(&throughput, "aria-label", &format!("全程吞吐 {speed}"));
            } else if self.short_sample {
                attr(
                    &throughput,
                    "aria-label",
                    &format!("可见 TPS {speed}，短样本"),
                );
            } else {
                let _ = throughput.remove_attribute("aria-label");
            }
            update_text(&find(&throughput, "span"), &speed);
            find(&throughput, "sup").set_hidden(!self.short_sample);
        }
        let cache = cell(".widget-cache", columns.cache);
        if columns.cache {
            let value = self
                .cache
                .map_or_else(|| "未知".into(), |number| number.to_string());
            let percent = self
                .cache
                .map_or_else(|| EMPTY.into(), |number| format!("{}%", number.round()));
            attr(&cache, "aria-label", &format!("缓存命中率 {value}"));
            update_text(&cache, &percent);
        }
        update_text(
            &cell(".widget-duration", columns.duration),
            &self.duration(),
        );
    }
}

struct RowView {
    slot: HtmlElement,
    request: HtmlElement,
    row: Row,
    index: usize,
    exiting: bool,
}

impl RowView {
    fn place(&mut self, index: usize, height: f64) {
        self.index = index;
        style(
            &self.slot,
            "transform",
            &format!("translateY({}px)", index as f64 * -height),
        );
    }

    fn exit(&mut self, exiting: bool, platform: &WidgetPlatform) {
        if self.exiting == exiting {
            return;
        }
        self.exiting = exiting;
        toggle(&self.slot, "data-exiting", exiting);
        toggle(&self.slot, "inert", exiting);
        platform.animate_row(&self.request, exiting, true);
    }
}

struct Listener {
    target: EventTarget,
    name: &'static str,
    callback: Closure<dyn FnMut(Event)>,
}

impl Drop for Listener {
    fn drop(&mut self) {
        let _ = self
            .target
            .remove_event_listener_with_callback(self.name, self.callback.as_ref().unchecked_ref());
    }
}

struct Menu {
    element: HtmlElement,
    origin: Option<HtmlElement>,
}

struct Surface {
    host: HtmlElement,
    panel: HtmlElement,
    error: HtmlElement,
    list: HtmlElement,
    idle: HtmlElement,
    footer: HtmlElement,
    heatmap: HtmlElement,
    heat_tooltip: HtmlElement,
    request_tooltip: HtmlElement,
    usage: HtmlElement,
    quotas: HtmlElement,
    heat: Vec<(HeatCell, HtmlElement)>,
    meters: Vec<HtmlElement>,
    quota_bars: Vec<QuotaBar>,
    summary: Option<Summary>,
    hovered_hour: Option<u8>,
    hovered_request: Option<String>,
    menu: Option<Menu>,
    rows: Vec<RowView>,
    settings: Option<Settings>,
    row_height: f64,
    quota_height: f64,
    last_layout: Option<(usize, usize)>,
    input_count: usize,
    dragging: bool,
    preview: bool,
    glass: bool,
    doc: Document,
    window: Window,
    platform: WidgetPlatform,
}

impl Surface {
    fn new(host: HtmlElement, platform: WidgetPlatform, preview: bool) -> Self {
        let window = web_sys::window().expect("widget window");
        let doc = host.owner_document().expect("widget document");
        let panel = create(&doc, "div", "widget-panel");
        panel.set_inner_html(SURFACE);
        attr(&panel, "role", if preview { "img" } else { "main" });
        attr(
            &panel,
            "aria-label",
            if preview {
                "请求悬浮窗布局示例"
            } else {
                "实时请求悬浮窗"
            },
        );
        attr(&panel, "data-theme", "dark");
        attr(&panel, "data-glass", "false");
        if !preview {
            panel.set_tab_index(-1);
        }
        toggle(&panel, "data-preview", preview);
        let mut surface = Self {
            error: find(&panel, ".widget-error"),
            list: find(&panel, ".widget-requests"),
            idle: find(&panel, ".widget-idle"),
            footer: find(&panel, ".widget-footer"),
            heatmap: find(&panel, ".widget-heatmap"),
            heat_tooltip: find(&panel, ".widget-heat-tooltip"),
            request_tooltip: find(&panel, ".widget-request-tooltip"),
            usage: find(&panel, ".widget-usage"),
            quotas: find(&panel, ".widget-quota-list"),
            heat: Vec::new(),
            meters: Vec::new(),
            quota_bars: Vec::new(),
            summary: None,
            hovered_hour: None,
            hovered_request: None,
            menu: None,
            rows: Vec::new(),
            settings: None,
            row_height: 0.,
            quota_height: 0.,
            last_layout: None,
            input_count: 0,
            dragging: false,
            preview,
            glass: false,
            panel,
            host,
            doc,
            window,
            platform,
        };
        add(&surface.host, &surface.panel);
        surface.set_geometry(Settings::default(), &JsValue::UNDEFINED);
        surface.set_usage(None);
        surface
    }

    fn set_appearance(&mut self, appearance: Appearance) {
        let theme = if appearance.theme.is_empty() {
            "dark"
        } else {
            &appearance.theme
        };
        attr(&self.panel, "data-theme", theme);
        if let Some(menu) = &self.menu {
            attr(&menu.element, "data-theme", theme);
        }
        self.glass = appearance.glass;
        attr(
            &self.panel,
            "data-glass",
            if self.glass { "true" } else { "false" },
        );
        self.error
            .set_hidden(self.glass || self.error.title().is_empty());
    }

    fn set_geometry(&mut self, settings: Settings, raw: &JsValue) {
        if self.settings.as_ref() == Some(&settings) {
            return;
        }
        let get = |name| Reflect::get(raw, &JsValue::from_str(name)).unwrap_or(JsValue::UNDEFINED);
        let design: Geometry = serde_wasm_bindgen::from_value(self.platform.geometry(
            settings.radius,
            get("columns"),
            get("columnWidths"),
        ))
        .expect("widget geometry");
        style(&self.panel, "--radius", &format!("{}px", settings.radius));
        style(
            &self.panel,
            "--heat-radius",
            &format!("{}px", design.heat_radius),
        );
        style(&self.panel, "--widget-padding", &design.padding);
        style(
            &self.panel,
            "--request-inline-padding",
            &format!("{}px", design.inline_padding),
        );
        style(&self.panel, "--request-columns", &design.tracks);
        style(&self.usage, "height", &format!("{}px", design.usage_height));
        self.row_height = design.row_height;
        self.quota_height = design.quota_height;
        if self
            .settings
            .as_ref()
            .is_none_or(|previous| previous.columns != settings.columns)
        {
            for view in &self.rows {
                view.row
                    .render(&view.request, &settings.columns, &self.platform);
            }
        }
        self.settings = Some(settings);
    }

    fn set_rows(&mut self, rows: Vec<Row>) {
        let columns = &self
            .settings
            .as_ref()
            .expect("widget geometry ready")
            .columns;
        self.input_count = rows.len();
        let mut incoming: Vec<Option<Row>> = rows.into_iter().map(Some).collect();
        self.rows.retain_mut(|view| {
            let next = incoming
                .iter_mut()
                .enumerate()
                .find(|(_, row)| row.as_ref().is_some_and(|row| row.id == view.row.id));
            if let Some((index, row)) = next {
                let row = row.take().expect("matching widget row");
                if view.row != row {
                    view.row = row;
                    view.row.render(&view.request, columns, &self.platform);
                }
                if view.index != index {
                    view.place(index, self.row_height);
                }
                if !self.preview {
                    view.exit(false, &self.platform);
                }
            } else if self.preview {
                view.slot.remove();
                return false;
            } else {
                view.exit(true, &self.platform);
            }
            true
        });
        for (index, row) in incoming.into_iter().enumerate() {
            let Some(row) = row else {
                continue;
            };
            let slot = create(&self.doc, "div", "widget-row-slot");
            let request = create(&self.doc, "div", "widget-request");
            request.set_inner_html(REQUEST);
            attr(&request, "data-request-id", &row.id);
            row.render(&request, columns, &self.platform);
            add(&slot, &request);
            add(&self.list, &slot);
            let mut view = RowView {
                slot,
                request,
                row,
                index,
                exiting: false,
            };
            view.place(index, self.row_height);
            if !self.preview {
                self.platform.animate_row(&view.request, false, false);
            }
            self.rows.push(view);
        }
        self.layout();
    }

    fn retire(&mut self, id: &str) {
        if let Some(index) = self
            .rows
            .iter()
            .position(|view| view.exiting && view.row.id == id)
        {
            let view = self.rows.remove(index);
            self.platform.cancel_row(&view.request);
            view.slot.remove();
            self.layout();
        }
    }

    fn layout(&mut self) {
        self.idle.set_hidden(!self.rows.is_empty());
        if self.preview {
            return;
        }
        let count = self
            .rows
            .iter()
            .map(|view| view.index + 1)
            .max()
            .unwrap_or_default();
        let dimensions = (count, self.input_count);
        if self.last_layout == Some(dimensions) {
            return;
        }
        let previous = self.last_layout.map_or(0, |(count, _)| count);
        if count > 0 || self.input_count == 0 {
            self.platform.layout(count);
        }
        if count != previous {
            self.platform.animate_panel(&self.panel, count > previous);
        }
        self.last_layout = Some(dimensions);
    }

    fn set_heat(&mut self, heat: Heat) {
        for cell in heat.cells {
            let prior = self
                .heat
                .iter_mut()
                .find(|(prior, _)| prior.hour == cell.hour);
            let mut keep_ripple = false;
            let element = if let Some((prior, node)) = prior {
                if *prior == cell {
                    continue;
                }
                keep_ripple = prior.current && cell.current && prior.tokens == cell.tokens;
                *prior = cell.clone();
                node.clone()
            } else {
                let node = create(&self.doc, "span", "widget-heatcell");
                attr(&node, "data-hour", &cell.hour.to_string());
                if !self.preview {
                    node.set_tab_index(0);
                }
                add(&self.heatmap, &node);
                self.heat.push((cell.clone(), node.clone()));
                node
            };
            attr(&element, "data-level", &cell.level.to_string());
            attr(
                &element,
                "data-future",
                if cell.future { "true" } else { "false" },
            );
            toggle(&element, "data-current", cell.current);
            if cell.current {
                attr(&element, "aria-current", "time");
            } else {
                let _ = element.remove_attribute("aria-current");
            }
            attr(
                &element,
                "aria-label",
                &format!(
                    "{}点至{}点，{} token",
                    cell.hour,
                    cell.hour + 1,
                    cell.tokens
                ),
            );
            if !keep_ripple {
                element.set_inner_html(if cell.current && cell.tokens > 0. {
                    r#"<i class="widget-heat-ripple" aria-hidden="true"></i>"#
                } else {
                    ""
                });
            }
        }
        if self.hovered_hour.is_some() {
            self.set_hover(self.hovered_hour);
        }
    }

    fn set_hover(&mut self, hour: Option<u8>) {
        if self.hovered_hour != hour {
            if let Some((_, element)) = self
                .heat
                .iter()
                .find(|(cell, _)| Some(cell.hour) == self.hovered_hour)
            {
                let _ = element.remove_attribute("aria-describedby");
            }
        }
        self.hovered_hour = hour;
        let target = self.heat.iter().find(|(cell, _)| Some(cell.hour) == hour);
        self.heat_tooltip.set_hidden(target.is_none());
        let Some((cell, element)) = target else {
            return;
        };
        attr(element, "aria-describedby", "heat-tooltip");
        let hour = cell.hour;
        let compact = |value| escape(&self.platform.compact(value));
        self.heat_tooltip.set_inner_html(&format!("<span>{hour:02}:00–{:02}:00</span><strong>{} <small>token</small></strong><span>↓ {}　↑ {}</span>",
            hour + 1, compact(cell.tokens), compact(cell.input), compact(cell.output)));
    }

    fn set_request_hover(&mut self, id: Option<String>) {
        if self.hovered_request == id {
            return;
        }
        for view in &self.rows {
            if Some(&view.row.id) == self.hovered_request.as_ref() {
                let _ = view.request.remove_attribute("aria-describedby");
            } else if Some(&view.row.id) == id.as_ref() {
                attr(&view.request, "aria-describedby", "request-tooltip");
            }
        }
        self.hovered_request = id;
        self.update_request_tooltip();
    }

    fn update_request_tooltip(&mut self) {
        let Some(id) = &self.hovered_request else {
            if !self.request_tooltip.hidden() {
                self.request_tooltip.set_hidden(true);
            }
            return;
        };
        let Some(view) = self
            .rows
            .iter()
            .find(|view| &view.row.id == id && !view.exiting)
        else {
            self.set_request_hover(None);
            return;
        };
        let tooltip = &self.request_tooltip;
        let mut field = tooltip.first_element_child();
        for value in view.row.tooltip(&self.platform) {
            let element = field.expect("request tooltip field");
            update_text(&element, &value);
            field = element.next_element_sibling();
        }
        if tooltip.hidden() {
            tooltip.set_hidden(false);
        }
        let panel_height = f64::from(self.panel.client_height());
        toggle(tooltip, "data-compact", panel_height < 82.);
        let height = f64::from(tooltip.offset_height());
        let row_top = f64::from(self.list.offset_top() + view.slot.offset_top())
            - view.index as f64 * self.row_height;
        let below = row_top + self.row_height + 3.;
        let above = row_top - height - 3.;
        let bottom_limit = (panel_height - height - 2.).max(0.);
        let top = if below <= bottom_limit || row_top < panel_height - below {
            below
        } else {
            above
        };
        style(
            tooltip,
            "top",
            &format!("{}px", top.clamp(0., bottom_limit)),
        );
    }

    fn set_usage(&mut self, summary: Option<Summary>) {
        let mut html = String::from("<span>今日 Token <strong>");
        if let Some(value) = &summary {
            let large = |number| self.platform.token_count(number);
            let compact = |number| escape(&self.platform.compact(number));
            let title = format!(
                "今日 {} Tokens，输入 {}，输出 {}",
                large(value.total),
                large(value.input),
                large(value.output)
            );
            attr(&self.usage, "aria-label", &title);
            self.usage.set_title(&title);
            let _ = write!(
                html,
                r#"{}</strong></span><small aria-hidden="true">↓ {} <span>↑ {}</span></small>"#,
                compact(value.total),
                compact(value.input),
                compact(value.output)
            );
        } else {
            let _ = self.usage.remove_attribute("aria-label");
            let _ = self.usage.remove_attribute("title");
            html.push_str("—</strong></span>");
        }
        self.usage.set_inner_html(&html);
        self.summary = summary;
    }

    fn set_quotas(&mut self, bars: Vec<QuotaBar>) {
        if self.quota_bars == bars {
            return;
        }
        for meter in self.meters.drain(..) {
            self.platform.unwatch_quota(&meter);
        }
        self.quotas.set_text_content(None);
        for bar in &bars {
            let container = create(&self.doc, "div", "widget-quota-bar");
            attr(&container, "lang", "en");
            style(&container, "height", &format!("{}px", self.quota_height));
            let remaining = bar
                .remaining_percent
                .filter(|value| value.is_finite())
                .map(|value| {
                    self.platform
                        .fixed(value, 1)
                        .parse::<f64>()
                        .unwrap_or(value)
                });
            let status = remaining.map_or_else(
                || "No quota data".into(),
                |value| format!("{value}% remaining"),
            );
            let reset = bar
                .resets_at
                .as_ref()
                .map_or_else(String::new, |value| self.platform.date(value));
            let details = if reset.is_empty() {
                String::new()
            } else {
                format!(" · Resets {reset}")
            };
            let title = format!("{} · {status}{details}", bar.label);
            container.set_title(&title);
            let meter = create(&self.doc, "div", "usage-meter");
            attr(&meter, "aria-label", &title);
            attr(
                &meter,
                "role",
                if remaining.is_some() {
                    "progressbar"
                } else {
                    "img"
                },
            );
            if let Some(value) = remaining {
                let clamped = value.clamp(0., 100.);
                attr(
                    &meter,
                    "data-period",
                    &self
                        .platform
                        .quota_period(bar.period.as_deref().unwrap_or_default(), &bar.label),
                );
                attr(&meter, "aria-valuenow", &clamped.to_string());
                attr(&meter, "aria-valuemin", "0");
                attr(&meter, "aria-valuemax", "100");
                style(&meter, "--quota-fill", &format!("{clamped}%"));
                let mut fill = String::from(
                    r#"<div class="usage-meter-fill"><span class="usage-meter-light"></span>"#,
                );
                for index in 0..9 {
                    let _ = write!(
                        fill,
                        r#"<i class="usage-meter-star" style="--star-x:{}%;--star-y:{}%;--star-delay:{}s"></i>"#,
                        14 + index * 9,
                        25 + (index * 37) % 50,
                        -f64::from(index) * 0.83
                    );
                }
                fill.push_str("</div>");
                meter.set_inner_html(&fill);
            }
            let caption = create(&self.doc, "div", "widget-quota-caption");
            attr(&caption, "aria-hidden", "true");
            let percent = remaining.map_or_else(|| EMPTY.into(), |value| format!("{value}%"));
            caption.set_inner_html(&format!(
                "<span>{}</span><strong>{percent}</strong>",
                escape(&bar.label)
            ));
            add(&container, &meter);
            add(&container, &caption);
            add(&self.quotas, &container);
            if remaining.is_some() {
                self.platform.watch_quota(&meter);
                self.meters.push(meter);
            }
        }
        self.quota_bars = bars;
    }

    fn set_frame(&mut self, frame: Frame, raw: &JsValue) {
        self.set_geometry(frame.settings, raw);
        self.error.set_title(&frame.error);
        attr(&self.error, "aria-label", &frame.error);
        self.set_appearance(frame.appearance);
        self.set_rows(frame.rows);
        self.footer.set_hidden(!frame.show_heatmap);
        if !frame.show_heatmap {
            self.set_hover(None);
        }
        if let Some(heat) = frame.heat {
            self.set_heat(heat);
        }
        self.usage.set_hidden(!frame.show_usage);
        if frame.usage_summary != self.summary {
            self.set_usage(frame.usage_summary);
        }
        self.set_quotas(frame.quota_bars);
        self.update_request_tooltip();
    }

    fn open_menu(&mut self, x: f64, y: f64, origin: Option<HtmlElement>) {
        self.close_menu(false);
        self.set_hover(None);
        self.set_request_hover(None);
        let menu = create(&self.doc, "div", "ass-menu-panel widget-context-menu");
        menu.set_inner_html(MENU);
        attr(&menu, "popover", "manual");
        attr(&menu, "role", "menu");
        attr(
            &menu,
            "data-theme",
            &self.panel.get_attribute("data-theme").unwrap_or_default(),
        );
        attr(&menu, "aria-label", "悬浮窗操作");
        add(&self.host, &menu);
        self.platform.show_popover(&menu);
        let width = f64::from(menu.offset_width());
        let height = f64::from(menu.offset_height());
        let viewport_width = self
            .window
            .inner_width()
            .ok()
            .and_then(|value| value.as_f64())
            .unwrap_or(width);
        let viewport_height = self
            .window
            .inner_height()
            .ok()
            .and_then(|value| value.as_f64())
            .unwrap_or(height);
        let left = x.min(viewport_width - width - 5.).max(5.);
        let top = y.min(viewport_height - height - 5.).max(5.);
        style(&menu, "left", &format!("{left}px"));
        style(&menu, "top", &format!("{top}px"));
        style(
            &menu,
            "--ass-menu-origin",
            &format!(
                "{} {}",
                if x > left + width / 2. {
                    "right"
                } else {
                    "left"
                },
                if y > top + height / 2. {
                    "bottom"
                } else {
                    "top"
                }
            ),
        );
        focus(&find(&menu, "[role=menuitem]"));
        self.menu = Some(Menu {
            element: menu,
            origin,
        });
    }

    fn close_menu(&mut self, restore_focus: bool) {
        let Some(menu) = self.menu.take() else {
            return;
        };
        menu.element.remove();
        if restore_focus {
            let origin = menu
                .origin
                .as_ref()
                .filter(|origin| origin.tab_index() >= 0)
                .unwrap_or(&self.panel);
            focus(origin);
            let hour = origin
                .get_attribute("data-hour")
                .and_then(|value| value.parse().ok());
            self.set_hover(hour);
        }
    }

    fn set_dragging(&mut self, dragging: bool) {
        if self.dragging == dragging {
            return;
        }
        self.dragging = dragging;
        if dragging {
            self.set_request_hover(None);
        }
        self.platform.drag(dragging);
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        for meter in &self.meters {
            self.platform.unwatch_quota(meter);
        }
        for row in &self.rows {
            self.platform.cancel_row(&row.request);
        }
        self.platform.cancel_panel(&self.panel);
        self.close_menu(false);
        self.panel.remove();
    }
}

#[wasm_bindgen]
pub struct RustWidgetSurface {
    _listeners: Vec<Listener>,
    surface: Rc<RefCell<Surface>>,
}

fn matching_element(event: &Event, selector: &str) -> Option<Element> {
    event
        .target()?
        .dyn_into::<Element>()
        .ok()?
        .closest(selector)
        .ok()
        .flatten()
}

fn listen(
    surface: &Rc<RefCell<Surface>>,
    target: &EventTarget,
    name: &'static str,
    action: fn(&mut Surface, Event),
) -> Listener {
    let weak = Rc::downgrade(surface);
    let callback: Closure<dyn FnMut(Event)> = Closure::new(move |event| {
        if let Some(surface) = weak.upgrade() {
            if let Ok(mut state) = surface.try_borrow_mut() {
                action(&mut state, event);
            }
        }
    });
    target
        .add_event_listener_with_callback(name, callback.as_ref().unchecked_ref())
        .expect("attach widget listener");
    Listener {
        target: target.clone(),
        name,
        callback,
    }
}

fn hover_heat(surface: &mut Surface, event: Event) {
    let hour = matching_element(&event, ".widget-heatcell")
        .and_then(|element| element.get_attribute("data-hour"))
        .and_then(|hour| hour.parse().ok());
    if surface.hovered_hour != hour {
        surface.set_hover(hour);
    }
}

fn handle_key(surface: &mut Surface, event: Event) {
    let Some(key) = event.dyn_ref::<KeyboardEvent>() else {
        return;
    };
    let key_name = key.key();
    if surface.menu.is_some() {
        if matches!(key_name.as_str(), "Escape" | "Tab") {
            event.prevent_default();
            surface.close_menu(true);
        }
    } else if key_name == "Escape" {
        surface.platform.hide();
    } else if key_name == "ContextMenu" || key.shift_key() && key_name == "F10" {
        let Some(origin) = event
            .target()
            .and_then(|target| target.dyn_into::<Element>().ok())
        else {
            return;
        };
        event.prevent_default();
        let position = origin.get_bounding_client_rect();
        surface.open_menu(position.left(), position.bottom(), origin.dyn_into().ok());
    }
}

#[wasm_bindgen]
impl RustWidgetSurface {
    #[wasm_bindgen(constructor)]
    pub fn new(host: HtmlElement, platform: WidgetPlatform, preview: bool) -> Self {
        let surface = Rc::new(RefCell::new(Surface::new(host, platform, preview)));
        let state = surface.borrow();
        let mut listeners = Vec::new();
        let panel = state.panel.unchecked_ref();
        let heatmap = state.heatmap.unchecked_ref();
        let attach = |target: &EventTarget, name, action| listen(&surface, target, name, action);
        listeners.push(attach(panel, "pointerover", |state, event| {
            if !state.dragging && state.menu.is_none() {
                let id = matching_element(&event, ".widget-request")
                    .and_then(|element| element.get_attribute("data-request-id"));
                state.set_request_hover(id);
            }
        }));
        listeners.push(attach(panel, "pointerleave", |state, _| {
            state.set_request_hover(None)
        }));
        listeners.push(attach(
            state.window.unchecked_ref(),
            "resize",
            |state, _| state.update_request_tooltip(),
        ));
        listeners.push(attach(heatmap, "pointerover", hover_heat));
        listeners.push(attach(heatmap, "focusin", hover_heat));
        listeners.push(attach(heatmap, "focusout", |state, _| {
            state.set_hover(None)
        }));
        listeners.push(attach(heatmap, "pointerleave", |state, _| {
            state.set_hover(None)
        }));
        if !preview {
            listeners.push(attach(panel, "contextmenu", |state, event| {
                let Some(mouse) = event.dyn_ref::<MouseEvent>() else {
                    return;
                };
                event.prevent_default();
                let origin = state
                    .doc
                    .active_element()
                    .and_then(|element| element.dyn_into().ok());
                state.open_menu(
                    f64::from(mouse.client_x()),
                    f64::from(mouse.client_y()),
                    origin,
                );
            }));
            listeners.push(attach(panel, "pointerdown", |state, event| {
                let Some(pointer) = event.dyn_ref::<PointerEvent>() else {
                    return;
                };
                if pointer.button() != 0
                    || !pointer.is_primary()
                    || state.menu.is_some()
                    || matching_element(
                        &event,
                        ".widget-heatcell, .widget-context-menu, button, a, input, select, textarea",
                    )
                    .is_some()
                {
                    return;
                }
                state.set_request_hover(None);
                if state.glass {
                    let _ = state.panel.set_pointer_capture(pointer.pointer_id());
                }
                state.set_dragging(true);
            }));
            for name in ["pointerup", "pointercancel", "lostpointercapture"] {
                listeners.push(attach(state.window.unchecked_ref(), name, |state, _| state.set_dragging(false)));
            }
            listeners.push(attach(panel, "ass-row-exit", |state, event| {
                if let Some(id) = matching_element(&event, ".widget-request")
                    .and_then(|element| element.get_attribute("data-request-id"))
                {
                    state.retire(&id);
                }
            }));
            listeners.push(attach(state.host.unchecked_ref(), "keydown", handle_key));
            listeners.push(attach(
                state.host.unchecked_ref(),
                "click",
                |state, event| {
                    if matching_element(&event, ".widget-context-menu button").is_some() {
                        state.platform.hide();
                    }
                },
            ));
            listeners.push(attach(
                state.doc.unchecked_ref(),
                "pointerdown",
                |state, event| {
                    if state.menu.is_some()
                        && matching_element(&event, ".widget-context-menu").is_none()
                    {
                        state.close_menu(false);
                    }
                },
            ));
            listeners.push(attach(state.window.unchecked_ref(), "blur", |state, _| {
                state.close_menu(false);
                state.set_dragging(false);
            }));
        }
        drop(state);
        Self {
            surface,
            _listeners: listeners,
        }
    }

    #[wasm_bindgen(getter)]
    pub fn panel(&self) -> HtmlElement {
        self.surface.borrow().panel.clone()
    }

    pub fn receive(&self, raw: JsValue) -> Result<(), JsValue> {
        let mut surface = self.surface.borrow_mut();
        if !surface.dragging {
            let frame = serde_wasm_bindgen::from_value(raw.clone())
                .map_err(|error| JsValue::from_str(&error.to_string()))?;
            surface.set_frame(frame, &raw);
        }
        Ok(())
    }

    #[wasm_bindgen(js_name = receiveTheme)]
    pub fn receive_theme(&self, raw: JsValue) -> Result<(), JsValue> {
        let appearance = serde_wasm_bindgen::from_value(raw)
            .map_err(|error| JsValue::from_str(&error.to_string()))?;
        self.surface.borrow_mut().set_appearance(appearance);
        Ok(())
    }
}
