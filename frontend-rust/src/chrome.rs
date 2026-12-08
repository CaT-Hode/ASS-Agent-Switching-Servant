use js_sys::Function;
use wasm_bindgen::{prelude::*, JsCast};
use web_sys::{Document, Element, Event, Node};

const NAVIGATION: [(&str, &str, &str); 7] = [
    ("overview", "LayoutGrid", "路由总览"),
    ("monitor", "Zap", "请求监控"),
    ("providers", "Boxes", "供应商与模型"),
    ("clients", "Monitor", "客户端与账户"),
    ("conversations", "MessagesSquare", "对话管理"),
    ("diagnostics", "Activity", "连接诊断"),
    ("settings", "Settings2", "设置"),
];

fn page_index(id: &str) -> Option<usize> {
    NAVIGATION.iter().position(|(key, _, _)| *key == id)
}

#[wasm_bindgen(js_name = navigationLabel)]
pub fn navigation_label(page: &str) -> Option<String> {
    page_index(page).map(|index| NAVIGATION[index].2.into())
}

#[wasm_bindgen(js_name = navigationMotion)]
pub fn navigation_motion(from: &str, to: &str) -> String {
    use std::cmp::Ordering;
    match page_index(to).cmp(&page_index(from)) {
        Ordering::Greater => "down",
        Ordering::Less => "up",
        Ordering::Equal => "fade",
    }
    .into()
}

struct ClickListener {
    target: Element,
    callback: Closure<dyn FnMut(Event)>,
}

impl ClickListener {
    fn new(target: &Element, mut activate: impl FnMut(Element) + 'static) -> Result<Self, JsValue> {
        let callback = Closure::new(move |event: Event| {
            if let Some(button) = event
                .target()
                .and_then(|target| target.dyn_into::<Node>().ok())
                .and_then(|node| node.dyn_ref::<Element>().cloned().or_else(|| node.parent_element()))
                .and_then(|element| element.closest("button").ok().flatten())
            {
                activate(button);
            }
        });
        target.add_event_listener_with_callback("click", callback.as_ref().unchecked_ref())?;
        Ok(Self { target: target.clone(), callback })
    }
}

impl Drop for ClickListener {
    fn drop(&mut self) {
        let _ = self.target.remove_event_listener_with_callback("click", self.callback.as_ref().unchecked_ref());
    }
}

fn element(doc: &Document, tag: &str, class: &str) -> Result<Element, JsValue> {
    let node = doc.create_element(tag)?;
    node.set_class_name(class);
    Ok(node)
}

fn child(root: &Element, selector: &str) -> Result<Element, JsValue> {
    root.query_selector(selector)?
        .ok_or_else(|| JsValue::from_str("ASS chrome element could not be created"))
}

fn append_icon(button: &Element, factory: &Function, name: &str, size: u8) -> Result<(), JsValue> {
    let icon = factory.call2(&JsValue::UNDEFINED, &name.into(), &size.into())?.dyn_into::<Node>()?;
    button.insert_before(&icon, button.first_child().as_ref())?;
    Ok(())
}

fn invoke(callback: &Function, action: Option<&str>) {
    let result = match action {
        Some(action) => callback.call1(&JsValue::UNDEFINED, &action.into()),
        None => callback.call0(&JsValue::UNDEFINED),
    };
    if let Err(error) = result {
        wasm_bindgen::throw_val(error);
    }
}

struct Sidebar {
    label: Element,
    nav: Element,
    bottom: Element,
    buttons: Vec<Element>,
    service: Element,
    service_title: Element,
    service_address: Element,
    service_hint: Element,
    active_page: Option<usize>,
    running: Option<bool>,
    port: Option<String>,
    _nav_click: ClickListener,
    _service_click: ClickListener,
}

impl Sidebar {
    fn new(root: &Element, doc: &Document, icon: &Function, navigate: Function, manage: Function) -> Result<Self, JsValue> {
        let label = element(doc, "div", "nav-label")?;
        label.set_text_content(Some("工作空间"));
        let nav = doc.create_element("nav")?;
        nav.set_attribute("aria-label", "主导航")?;

        let mut buttons = Vec::with_capacity(NAVIGATION.len());
        for (_, name, title) in NAVIGATION {
            let button = element(doc, "button", "")?;
            let text = doc.create_element("span")?;
            text.set_text_content(Some(title));
            append_icon(&button, icon, name, 21)?;
            button.append_child(&text)?;
            nav.append_child(&button)?;
            buttons.push(button);
        }
        let nav_buttons = buttons.clone();
        let nav_click = ClickListener::new(&nav, move |button| {
            if let Some(index) = nav_buttons.iter().position(|node| node == &button) {
                invoke(&navigate, Some(NAVIGATION[index].0));
            }
        })?;

        let bottom = element(doc, "div", "sidebar-bottom")?;
        bottom.set_inner_html(concat!(
            "<section class=\"sidebar-service\" aria-label=\"路由服务状态\">",
            "<div class=\"sidebar-service-heading\" role=\"status\">",
            "<span class=\"status-dot\" aria-hidden=\"true\"></span><strong></strong></div>",
            "<span class=\"mono\"></span><small></small><button class=\"button\">管理客户端接入</button></section>"
        ));
        let service = child(&bottom, "section")?;
        let service_title = child(&service, "strong")?;
        let service_address = child(&service, ".mono")?;
        let service_hint = child(&service, "small")?;
        let manage_button = child(&service, "button")?;
        append_icon(&manage_button, icon, "Settings2", 16)?;
        let service_click = ClickListener::new(&manage_button, move |_| invoke(&manage, None))?;

        root.append_child(&label)?;
        root.append_child(&nav)?;
        root.append_child(&bottom)?;
        Ok(Self {
            label, nav, bottom, buttons, service, service_title, service_address, service_hint,
            active_page: None, running: None, port: None, _nav_click: nav_click, _service_click: service_click,
        })
    }

    fn select(&mut self, page: &str) -> Result<(), JsValue> {
        let next = page_index(page);
        if self.active_page != next {
            if let Some(index) = self.active_page {
                self.buttons[index].set_class_name("");
                self.buttons[index].remove_attribute("aria-current")?;
            }
            if let Some(index) = next {
                self.buttons[index].set_class_name("active");
                self.buttons[index].set_attribute("aria-current", "page")?;
            }
            self.active_page = next;
        }
        Ok(())
    }

    fn update_service(&mut self, running: bool, port: String) {
        if self.running != Some(running) {
            let (class, title, hint) = if running {
                ("sidebar-service", "路由服务已就绪", "HTTP · 本机路由")
            } else {
                ("sidebar-service stopped", "路由服务已停止", "当前请求无法经由 ASS 转发")
            };
            self.service.set_class_name(class);
            self.service_title.set_text_content(Some(title));
            self.service_hint.set_text_content(Some(hint));
            self.running = Some(running);
        }
        if self.port.as_deref() != Some(port.as_str()) {
            self.service_address.set_text_content(Some(&format!("127.0.0.1:{port}")));
            self.port = Some(port);
        }
    }
}

impl Drop for Sidebar {
    fn drop(&mut self) {
        for node in [&self.label, &self.nav, &self.bottom] {
            node.remove();
        }
    }
}

const MAXIMIZED_ICON: &str = "<path d=\"M3.5 3.5v-2h7v7h-2M1.5 3.5h7v7h-7Z\" />";
const RESTORED_ICON: &str = "<rect x=\"1.5\" y=\"1.5\" width=\"9\" height=\"9\" />";

struct WindowControls {
    root: Element,
    maximize: Element,
    maximize_icon: Element,
    maximized: bool,
    focused: bool,
    sequence: f64,
    _click: ClickListener,
}

impl WindowControls {
    fn new(header: &Element, doc: &Document, action: Function) -> Result<Self, JsValue> {
        let root = element(doc, "div", "window-controls")?;
        root.set_attribute("aria-label", "窗口操作")?;
        root.set_attribute("data-focused", "true")?;
        root.set_inner_html(concat!(
            "<button type=\"button\" aria-label=\"最小化\" title=\"最小化\">",
            "<svg viewBox=\"0 0 12 12\" fill=\"none\" stroke=\"currentColor\" aria-hidden=\"true\">",
            "<path d=\"M1 6h10\" /></svg></button>",
            "<button type=\"button\" aria-label=\"最大化\" title=\"最大化\">",
            "<svg viewBox=\"0 0 12 12\" fill=\"none\" stroke=\"currentColor\" aria-hidden=\"true\"></svg></button>",
            "<button type=\"button\" aria-label=\"关闭\" title=\"关闭到托盘\">",
            "<svg viewBox=\"0 0 12 12\" fill=\"none\" stroke=\"currentColor\" aria-hidden=\"true\">",
            "<path d=\"m1.5 1.5 9 9m0-9-9 9\" /></svg></button>"
        ));
        let minimize = child(&root, "button:first-child")?;
        let maximize = child(&root, "button:nth-child(2)")?;
        let close = child(&root, "button:last-child")?;
        let maximize_icon = child(&maximize, "svg")?;
        maximize_icon.set_inner_html(RESTORED_ICON);
        let actions = [(minimize, "minimize"), (maximize.clone(), "toggle-maximize"), (close, "close")];
        let click = ClickListener::new(&root, move |button| {
            if let Some((_, action_id)) = actions.iter().find(|(node, _)| node == &button) {
                invoke(&action, Some(action_id));
            }
        })?;
        header.append_child(&root)?;
        Ok(Self { root, maximize, maximize_icon, maximized: false, focused: true, sequence: -1.0, _click: click })
    }

    fn update(&mut self, maximized: bool, focused: bool, sequence: f64) -> Result<(), JsValue> {
        if self.sequence > sequence {
            return Ok(());
        }
        self.sequence = sequence;
        if self.maximized != maximized {
            let (title, icon) = if maximized { ("还原窗口", MAXIMIZED_ICON) } else { ("最大化", RESTORED_ICON) };
            self.maximize.set_attribute("aria-label", title)?;
            self.maximize.set_attribute("title", title)?;
            self.maximize_icon.set_inner_html(icon);
            self.maximized = maximized;
        }
        if self.focused != focused {
            self.root.set_attribute("data-focused", if focused { "true" } else { "false" })?;
            self.focused = focused;
        }
        Ok(())
    }
}

impl Drop for WindowControls {
    fn drop(&mut self) {
        self.root.remove();
    }
}

#[wasm_bindgen]
pub struct AppChrome {
    sidebar: Sidebar,
    window: Option<WindowControls>,
}

#[wasm_bindgen]
impl AppChrome {
    #[wasm_bindgen(constructor)]
    pub fn new(
        sidebar: Element,
        header: Option<Element>,
        create_icon: Function,
        navigate: Function,
        manage: Function,
        window_action: Function,
    ) -> Result<AppChrome, JsValue> {
        let doc = sidebar.owner_document().ok_or_else(|| JsValue::from_str("ASS chrome has no document"))?;
        let sidebar = Sidebar::new(&sidebar, &doc, &create_icon, navigate, manage)?;
        let window = header.map(|header| WindowControls::new(&header, &doc, window_action)).transpose()?;
        Ok(Self { sidebar, window })
    }

    #[wasm_bindgen(js_name = updateSidebar)]
    pub fn update_sidebar(&mut self, page: &str, running: bool, port: String) -> Result<(), JsValue> {
        self.sidebar.select(page)?;
        self.sidebar.update_service(running, port);
        Ok(())
    }

    #[wasm_bindgen(js_name = updateWindow)]
    pub fn update_window(&mut self, maximized: bool, focused: bool, sequence: f64) -> Result<(), JsValue> {
        if let Some(window) = &mut self.window {
            window.update(maximized, focused, sequence)?;
        }
        Ok(())
    }
}
