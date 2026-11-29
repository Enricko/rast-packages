//! The `ask` tool: the model asks the person a few questions before it goes
//! on, when their request leaves real choices open ("Build a profile site
//! and deploy it": which domain?).
//!
//! Each question is answered in words (`text`), by one of the offered
//! answers (`single`) or by several (`multi`); a choice question also takes
//! an answer of the person's own. The call waits like a tool request
//! ([`crate::tools::asks_first`]): the chat shows the questions as a form,
//! and the answers (`POST …/tools/{callId}` with `decision: "answer"`) become
//! the call's result. Skipping them tells the model to go on as it thinks
//! best.

use serde_json::{json, Value};

/// Questions in one call, and choices in one question.
pub const MAX_QUESTIONS: usize = 4;
pub const MAX_OPTIONS: usize = 8;
/// The longest answer to one question.
const MAX_ANSWER_CHARS: usize = 4000;

/// What the model hears when the person skips the questions.
pub const SKIPPED: &str = "The person skipped these questions. Go on with what you think best, \
and say briefly which choices you made.";

pub fn description() -> String {
    format!(
        "Ask the person up to {MAX_QUESTIONS} short questions and wait for their answers, when their \
         request leaves a real choice open that changes what you do: where to deploy and on which \
         domain, a name, a style, which features, which of several files. Ask before doing the work, \
         not for things you can find out with your tools or that have a sensible default. \
         Each question is answered in words (kind \"text\", with an example in \"placeholder\"), \
         by one of the \"options\" (kind \"single\") or by several (kind \"multi\"); choice questions \
         also take an answer of their own. Offer 2 to {MAX_OPTIONS} likely answers as options, the \
         one you recommend first. Write the questions in the person's language."
    )
}

pub fn parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "questions": {
                "type": "array",
                "minItems": 1,
                "maxItems": MAX_QUESTIONS,
                "items": {
                    "type": "object",
                    "properties": {
                        "question": {"type": "string", "description": "The question, one line"},
                        "kind": {"type": "string", "enum": ["text", "single", "multi"]},
                        "options": {"type": "array", "items": {"type": "string"}, "maxItems": MAX_OPTIONS, "description": "single and multi: the answers to pick from"},
                        "placeholder": {"type": "string", "description": "text: an example answer, like \"myname.dev\""},
                    },
                    "required": ["question", "kind"],
                    "additionalProperties": false,
                },
            },
        },
        "required": ["questions"],
        "additionalProperties": false,
    })
}

/// The questions of a call (as many as it asks, at most [`MAX_QUESTIONS`]).
fn questions(input: &Value) -> Vec<&Value> {
    input
        .get("questions")
        .and_then(Value::as_array)
        .map(|list| list.iter().take(MAX_QUESTIONS).collect())
        .unwrap_or_default()
}

fn cut(text: &str) -> String {
    text.trim().chars().take(MAX_ANSWER_CHARS).collect()
}

/// The call's result from the person's answers: one per question, in
/// order, a string or (several choices) a list of strings.
pub fn answered(input: &Value, answers: &[Value]) -> Result<String, String> {
    let asked = questions(input);
    if answers.len() > asked.len().max(1) {
        return Err("more answers than questions".into());
    }
    let mut out = String::from("The person answered:");
    for (n, question) in asked.iter().enumerate() {
        let text = question
            .get("question")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let answer = match answers.get(n) {
            Some(Value::String(s)) => cut(s),
            Some(Value::Array(items)) => {
                let mut picked = Vec::new();
                for item in items.iter().take(MAX_OPTIONS + 1) {
                    let Some(item) = item.as_str() else {
                        return Err("an answer is text or a list of texts".into());
                    };
                    let item = cut(item);
                    if !item.is_empty() {
                        picked.push(item);
                    }
                }
                picked.join(", ")
            }
            None | Some(Value::Null) => String::new(),
            Some(_) => return Err("an answer is text or a list of texts".into()),
        };
        let answer = if answer.is_empty() {
            "(left empty)".to_string()
        } else {
            answer
        };
        out.push_str(&format!("\n{}. {text}\n   {answer}", n + 1));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_go_back_to_the_model_by_question() {
        let input = json!({"questions": [
            {"question": "Which domain?", "kind": "text", "placeholder": "myname.dev"},
            {"question": "Which style?", "kind": "single", "options": ["Minimal", "Bold"]},
            {"question": "Which sections?", "kind": "multi", "options": ["About", "Projects", "Contact"]},
        ]});
        let out = answered(
            &input,
            &[
                json!("lufria.tech"),
                json!("Minimal"),
                json!(["About", "Contact"]),
            ],
        )
        .unwrap();
        assert_eq!(
            out,
            "The person answered:\n1. Which domain?\n   lufria.tech\n2. Which style?\n   Minimal\n3. Which sections?\n   About, Contact"
        );
        let partly = answered(&input, &[json!("  ")]).unwrap();
        assert!(partly.contains("1. Which domain?\n   (left empty)"));
        assert!(partly.contains("3. Which sections?\n   (left empty)"));
        assert!(answered(&input, &[json!(1)]).is_err());
        assert!(answered(&input, &[json!("a"), json!("b"), json!("c"), json!("d")]).is_err());
    }
}
