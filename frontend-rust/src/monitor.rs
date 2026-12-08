use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use wasm_bindgen::prelude::*;

const FIELDS: usize = 9;
const STATS: usize = 29;
const LIVE_ESTIMATED: usize = 6;
const TPS_ESTIMATED: usize = 23;
const HOUR: f64 = 3_600_000.0;
const BUCKETS: usize = 30;
const INDEX: usize = 0;
const PROVIDER: usize = 1;
const MODEL: usize = 2;
const CLIENT: usize = 3;
const STATUS: usize = 8;
const RUNNING: u32 = 0;

type Statistics = [f64; STATS];

#[wasm_bindgen]
pub struct MonitorRows {
    fields: Box<[u32]>,
    numbers: Box<[f64]>,
    labels: Vec<(String, String)>,
}

#[wasm_bindgen]
impl MonitorRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        fields: Box<[u32]>,
        numbers: Box<[f64]>,
        labels: JsValue,
    ) -> Result<MonitorRows, JsError> {
        let labels: Vec<(String, String)> = serde_wasm_bindgen::from_value(labels)?;
        if fields.len() % FIELDS != 0
            || numbers.len() != fields.len() / FIELDS * (STATS + 1)
            || fields.chunks_exact(FIELDS).any(|row| {
                row[PROVIDER..STATUS]
                    .iter()
                    .any(|&id| id as usize >= labels.len())
            })
        {
            return Err(JsError::new("Invalid request monitor snapshot"));
        }
        Ok(MonitorRows {
            fields,
            numbers,
            labels,
        })
    }
}

impl MonitorRows {
    fn rows(&self, detail: bool) -> impl Iterator<Item = Row<'_>> {
        self.fields
            .chunks_exact(FIELDS)
            .zip(self.numbers.chunks_exact(STATS + 1))
            .map(move |(fields, numbers)| Row {
                detail,
                fields,
                numbers,
                labels: &self.labels,
            })
    }
}

#[derive(Clone, Copy)]
struct Row<'a> {
    detail: bool,
    fields: &'a [u32],
    numbers: &'a [f64],
    labels: &'a [(String, String)],
}

impl<'a> Row<'a> {
    fn time(self) -> f64 {
        self.numbers[0]
    }

    fn label(self, index: usize) -> &'a str {
        &self.labels[self.fields[index] as usize].0
    }

    fn running(self) -> bool {
        self.fields[STATUS] == RUNNING
    }

    fn matches(self, options: &Options, since: f64, now: f64, status: Option<u32>) -> bool {
        self.time() >= since
            && self.time() <= now
            && (options.diagnostics || self.label(CLIENT) != "diagnostics")
            && (options.provider == "all" || self.label(PROVIDER) == options.provider)
            && (options.client == "all" || self.label(CLIENT) == options.client)
            && status.is_none_or(|status| self.fields[STATUS] == status)
            && (options.search.is_empty()
                || self.fields[PROVIDER..STATUS]
                    .iter()
                    .enumerate()
                    .any(|(index, &id)| {
                        index + PROVIDER != CLIENT
                            && self.labels[id as usize].1.contains(&options.search)
                    }))
    }
}

#[derive(Deserialize)]
struct Options {
    provider: String,
    client: String,
    status: String,
    diagnostics: bool,
    search: String,
}

#[derive(Serialize)]
struct Group<'a> {
    name: &'a str,
    providers: Vec<&'a str>,
    models: Vec<&'a str>,
    stats: Statistics,
}

#[derive(Serialize)]
struct Bucket {
    time: f64,
    end: f64,
    stats: Statistics,
}

#[derive(Serialize)]
struct View<'a> {
    indices: Vec<u32>,
    total: Statistics,
    groups: Vec<Group<'a>>,
    buckets: Vec<Bucket>,
}

fn add(stats: &mut Statistics, values: &[f64]) {
    for (total, &value) in stats.iter_mut().zip(values) {
        *total += value;
    }
    stats[LIVE_ESTIMATED] = stats[LIVE_ESTIMATED].min(1.0);
    stats[TPS_ESTIMATED] = stats[TPS_ESTIMATED].min(1.0);
}

fn push_unique<'a>(set: &mut Vec<&'a str>, value: &'a str) {
    if !set.contains(&value) {
        set.push(value);
    }
}

fn build_view<'a>(
    details: &'a MonitorRows,
    archive: &'a MonitorRows,
    options: &Options,
    now: f64,
    duration: f64,
    provider_group: bool,
) -> View<'a> {
    let since = if duration == 0.0 { 0.0 } else { now - duration };
    let status = match options.status.as_str() {
        "all" => None,
        "running" => Some(RUNNING),
        "observed" => Some(1),
        "success" => Some(2),
        "failed" => Some(3),
        _ => Some(u32::MAX),
    };
    let mut matching: Vec<_> = details
        .rows(true)
        .chain(archive.rows(false))
        .filter(|row| row.matches(options, since, now, status))
        .collect();
    matching.sort_by(|a, b| {
        b.running()
            .cmp(&a.running())
            .then_with(|| b.time().total_cmp(&a.time()))
    });

    let start = if duration == 0.0 {
        matching
            .iter()
            .fold(now - HOUR, |start, row| start.min(row.time()))
    } else {
        since
    };
    let step = (now - start) / BUCKETS as f64;
    let step = if step == 0.0 { 1.0 } else { step };
    let mut view = View {
        indices: Vec::new(),
        total: [0.0; STATS],
        groups: Vec::new(),
        buckets: (0..BUCKETS)
            .map(|i| Bucket {
                time: start + i as f64 * step,
                end: start + (i + 1) as f64 * step,
                stats: [0.0; STATS],
            })
            .collect(),
    };
    let mut group_indices = HashMap::new();
    for row in matching {
        if row.detail {
            view.indices.push(row.fields[INDEX]);
        }
        let values = &row.numbers[1..];
        add(&mut view.total, values);
        if !row.running() {
            let index = (((row.time() - start) / step).floor() as usize).min(BUCKETS - 1);
            add(&mut view.buckets[index].stats, values);
        }

        let provider = row.label(PROVIDER);
        let model = row.label(MODEL);
        let name = if provider_group { provider } else { model };
        let index = *group_indices.entry(name).or_insert_with(|| {
            let index = view.groups.len();
            view.groups.push(Group {
                name,
                providers: Vec::new(),
                models: Vec::new(),
                stats: [0.0; STATS],
            });
            index
        });
        let group = &mut view.groups[index];
        add(&mut group.stats, values);
        push_unique(&mut group.providers, provider);
        push_unique(&mut group.models, model);
    }
    view.groups
        .sort_by(|a, b| b.stats[0].total_cmp(&a.stats[0]));
    view
}

#[wasm_bindgen(js_name = requestMonitorView)]
pub fn request_monitor_view(
    details: &MonitorRows,
    archive: &MonitorRows,
    options: JsValue,
    now: f64,
    duration: f64,
    provider_group: bool,
) -> Result<JsValue, JsError> {
    let options = serde_wasm_bindgen::from_value(options)?;
    let view = build_view(details, archive, &options, now, duration, provider_group);
    Ok(serde_wasm_bindgen::to_value(&view)?)
}
