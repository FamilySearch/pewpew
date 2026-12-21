use super::*;

use config::templating::Regular;
use futures::TryStreamExt;
use http_body_util::{combinators::BoxBody, BodyExt};

pub(super) struct ResponseHandler {
    pub(super) provider_delays: ProviderDelays,
    pub(super) template_values: TemplateValues,
    pub(super) outgoing: Arc<Vec<Outgoing>>,
    pub(super) now: Instant,
    pub(super) stats_tx: StatsTx,
    pub(super) tags: Arc<BTreeMap<Arc<str>, Template<String, Regular, True>>>,
}

impl ResponseHandler {
    // this function is not async because of a compiler bug which raises a nonsensical error
    // https://github.com/rust-lang/rust/issues/71723
    pub(super) fn handle<F>(
        self,
        response: hyper::Response<BoxBody<bytes::Bytes, std::io::Error>>,
        auto_returns: Option<F>,
    ) -> impl Future<Output = Result<(), RecoverableError>>
    where
        F: Future<Output = ()> + Send,
    {
        log::debug!("ResponseHandler::handle response=\"{:?}\"", response);
        let status_code = response.status();
        let status = status_code.as_u16();
        let headers = response.headers().clone(); // For logging
        log::debug!(
            "ResponseHandler::handle status_code=\"{}\", status=\"{}\", headers={:?}",
            status_code,
            status,
            headers
        );
        let response_provider = json::json!({ "status": status });
        let mut template_values = self.template_values;
        template_values.insert("response".into(), response_provider);
        handle_response_requirements(
            template_values
                .get_mut("response")
                .expect("template_values should have `response`")
                .as_object_mut()
                .expect("`response` in template_values should be an object"),
            &response,
        );
        let included_outgoing_indexes = self
            .outgoing
            .iter()
            .enumerate()
            .map(|(i, _)| {
                // TODO: maybe remove this part?
                handle_response_requirements(
                    template_values
                        .get_mut("response")
                        .expect("template_values should have `response`")
                        .as_object_mut()
                        .expect("`response` in template_values should be an object"),
                    &response,
                );
                Ok(Some(i))
            })
            .filter_map(Result::transpose)
            .collect::<Result<BTreeSet<_>, RecoverableError>>();
        let included_outgoing_indexes = match included_outgoing_indexes {
            Ok(i) => i,
            Err(e) => {
                // BodyHandler never runs for this response, so log its outcome here
                log::info!(
                    "response {} status={} rtt={} error={}",
                    EndpointTemplateTags(&self.tags, template_values.as_json()),
                    status,
                    Millis(self.now.elapsed().as_micros() as u64),
                    e
                );
                return future::err(e).a();
            }
        };
        let ce_header = response.headers().get("content-encoding").map(|h| {
            h.to_str()
                .expect("content-encoding header should cast to str")
        });
        let ce_header = ce_header.unwrap_or("");
        let body_future = match body_reader::Compression::try_from(ce_header) {
            Some(ce) => {
                let body = response
                    .into_data_stream()
                    .map_err(|e| RecoverableError::BodyErr(Arc::new(e)));
                let br = body_reader::BodyReader::new(ce);
                let body_buffer = bytes::BytesMut::new();
                body.try_fold(
                    (br, body_buffer),
                    |(mut br, mut body_buffer), chunks| match br.decode(chunks, &mut body_buffer) {
                        Ok(_) => future::ready(Ok((br, body_buffer))),
                        Err(e) => future::ready(Err(RecoverableError::BodyErr(Arc::new(e)))),
                    },
                )
                .map_ok(|(_, body_buffer)| {
                    let body_string = str::from_utf8(&body_buffer).unwrap_or("<<binary data>>");
                    let value = match json::from_str(body_string) {
                            Ok(json::Value::String(s)) => {
                                log::info!("using literal string {s:?} for json");
                                json::Value::String(s)
                            }
                            Ok(other) => other,
                            Err(e) => {
                                if !body_string.is_empty() {
                                    log::debug!("error converting string {body_string:?} to json ({e}); using original string as fallback");
                                }
                                json::Value::String(body_string.to_owned())
                            }
                        };
                    Some(value)
                })
                .a()
            }
            None => {
                // when we don't need the body, skip parsing it, but make sure we get it all
                response
                    .into_data_stream()
                    .map_err(|e| RecoverableError::BodyErr(Arc::new(e)))
                    .try_fold((), |_, _| future::ok(()))
                    .map_ok(|_| None)
                    .b()
            }
        };
        let provider_delays = self.provider_delays;
        let now = self.now;
        let outgoing = self.outgoing;
        let stats_tx = self.stats_tx;
        let tags = self.tags;
        body_future
            .then(move |body_value| {
                log::debug!("ResponseHandler::handle status={:?} headers={:?} tags={:?} body_value=\"{:?}\"", status, headers, tags, body_value);
                let bh = BodyHandler {
                    included_outgoing_indexes,
                    now,
                    outgoing,
                    provider_delays,
                    stats_tx,
                    status,
                    tags,
                    template_values,
                };
                bh.handle(body_value, auto_returns)
            })
            .b()
    }
}

fn handle_response_requirements(
    rp: &mut json::map::Map<String, json::Value>,
    response: &Response<BoxBody<bytes::Bytes, std::io::Error>>,
) {
    // check if we need the response startline and it hasn't already been set
    rp.entry("start_line")
        .or_insert_with(|| format!("{:?} {}", response.version(), response.status()).into());
    // preserve compatability
    rp.entry("start-line")
        .or_insert_with(|| format!("{:?} {}", response.version(), response.status()).into());
    // check if we need response.headers and it hasn't already been set
    rp.entry("headers").or_insert_with(|| {
        json::Value::Object({
            let mut headers_json = json::Map::new();
            for (k, v) in response.headers() {
                headers_json.insert(
                    k.as_str().to_string(),
                    json::Value::String(String::from_utf8_lossy(v.as_bytes()).into_owned()),
                );
            }
            headers_json
        })
    });
    // check if we need response.headers_all and it hasn't already been set
    rp.entry("headers_all").or_insert_with(|| {
        json::Value::Object({
            let mut headers_json = json::Map::new();
            for (k, v) in response.headers() {
                headers_json
                    .entry(k.as_str())
                    .or_insert_with(|| json::Value::Array(Vec::new()))
                    .as_array_mut()
                    .expect("should be a json array")
                    .push(json::Value::String(
                        String::from_utf8_lossy(v.as_bytes()).into_owned(),
                    ))
            }
            headers_json
        })
    });
    // preserve compatability
    rp.entry("headers-all").or_insert_with(|| {
        json::Value::Object({
            let mut headers_json = json::Map::new();
            for (k, v) in response.headers() {
                headers_json
                    .entry(k.as_str())
                    .or_insert_with(|| json::Value::Array(Vec::new()))
                    .as_array_mut()
                    .expect("should be a json array")
                    .push(json::Value::String(
                        String::from_utf8_lossy(v.as_bytes()).into_owned(),
                    ))
            }
            headers_json
        })
    });
    // the actual adding of the body happens later
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::executor::block_on;

    #[test]
    fn handles_response() {
        let template_values = TemplateValues::new();
        let outgoing = Vec::new().into();
        let now = Instant::now();
        let (stats_tx, _) = futures_channel::unbounded();
        let tags = Arc::new(BTreeMap::new());
        let rh = ResponseHandler {
            provider_delays: ProviderDelays::new(),
            template_values,
            outgoing,
            now,
            stats_tx,
            tags,
        };

        let auto_returns: Option<futures::future::Pending<_>> = None;

        let r = block_on(rh.handle(Default::default(), auto_returns));
        assert!(r.is_ok());
    }

    #[test]
    fn logs_where_clause_error_on_the_response_line() {
        super::super::test_logger::init();
        let id = "where-err";
        // `response.foo` is null, so indexing into it fails when the where clause runs
        let query = config::query::Query::simple(
            "1".to_owned(),
            vec![],
            Some("response.foo.bar == 1".to_owned()),
        )
        .unwrap();
        let (tx, _rx) = channel::channel(channel::Limit::Static(1), false, "where-err");
        let outgoing = vec![Outgoing::new(
            query,
            config::common::ProviderSend::Force,
            ProviderOrLogger::Provider(tx),
        )]
        .into();
        let (stats_tx, _stats_rx) = futures_channel::unbounded();
        let rh = ResponseHandler {
            provider_delays: ProviderDelays::new(),
            template_values: json::json!({"response": {}}).into(),
            outgoing,
            now: Instant::now(),
            stats_tx,
            tags: Arc::new(
                maplit::btreemap! {"_id".into() => Template::new_literal(id.to_owned())},
            ),
        };

        let auto_returns: Option<futures::future::Pending<_>> = None;
        // The where clause runs with the rest of the query in BodyHandler, so the error is reported on the one
        // response line rather than failing the request
        let _ = block_on(rh.handle(Default::default(), auto_returns));

        let lines = super::super::test_logger::info_lines(id);
        assert_eq!(lines.len(), 1, "{:?}", lines);
        assert!(
            lines[0].starts_with("response endpoint=where-err "),
            "{:?}",
            lines
        );
        assert!(lines[0].contains(" status=200 rtt="), "{:?}", lines);
        assert!(lines[0].contains(" error="), "{:?}", lines);
    }
}
