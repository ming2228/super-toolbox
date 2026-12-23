use super::engine;
use axum::{routing::post, Router};
use serde_json::{json, Value};

async fn run(input: Value) -> Result<Value, String> {
    let job = json!({
        "input":input,
        "data":{"vars":{"env":{"copy":"","part":"hidden"}},"defaults":{},"cookies":[],
                "maskedValues":["{{part}} /!","secret-cookie"]}
    });
    let (_keep, cancel) = tokio::sync::oneshot::channel();
    engine::execute(
        job.to_string(),
        Default::default(),
        reqwest::Client::new(),
        cancel,
    )
    .await
}

#[tokio::test]
async fn masked_output_preserves_cookie_and_variable_writes() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let router = Router::new().route(
        "/",
        post(|body: String| async {
            (
                [
                    ("set-cookie", "id=secret-cookie"),
                    ("x-result", "hidden /!"),
                ],
                body,
            )
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let output = run(json!({
        "url":url,"method":"POST","environmentId":"env","bodyMode":"raw","bodyText":"{{part}} /!",
        "query":[{"key":"q","value":"{{part}} /!"}],
        "preOps":[
            {"type":"setVar","key":"copied","scope":"collection","value":"{{part}} /!"},
            {"type":"script","code":"console.log('before: hidden /!'); await pm.sendRequest({method:'POST',url:pm.request.url,body:'secret-cookie'})"}
        ],
        "postScript":"pm.environment.set('copy',pm.response.text()); pm.test('read',()=>{throw Error(pm.response.text())})"
    })).await.unwrap();
    server.abort();
    assert_eq!(output["collectionWrites"]["copied"], "hidden /!");
    assert_eq!(output["envWrites"]["copy"], "hidden /!");
    assert_eq!(output["cookies"][0]["values"][0], "id=secret-cookie");
    let result = &output["result"];
    assert_eq!(result["status"], 200);
    assert_eq!(result["preRequests"][0]["body"], "[REDACTED]");
    assert_eq!(result["body"], "[REDACTED]");
    assert_eq!(result["logs"][0], "before: [REDACTED]");
    assert_eq!(result["tests"][0]["passed"], false);
    assert!(!result.to_string().contains("hidden"));
    assert!(!result.to_string().contains("secret-cookie"));
}

#[tokio::test]
async fn masked_script_errors_keep_context() {
    let error = run(json!({
        "url":"http://localhost/", "preScript":"throw Error('failed: secret-cookie')"
    }))
    .await
    .unwrap_err();
    assert!(error.contains("failed: [REDACTED]"), "{error}");
}
