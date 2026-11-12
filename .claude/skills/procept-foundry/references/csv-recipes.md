# CSV recipes

Pick the shape closest to the user's data. Always keep grading columns out of
the prompt template.

## 1. Exact answer (labels, numbers)

```csv
question,answer
"What is 17 * 3?","51"
"Capital of Australia?","Canberra"
```

- Grading: **Exact answer**, golden column `answer`
- Template: `Answer concisely.\nQuestion: {{question}}`
- Output format: `{"answer": "the final answer only"}`

## 2. Per-row text rubric (open-ended, FrontierScience style)

```csv
problem,answer
"Explain what a mammal is.","Points: 1, Item: Definition - warm-blooded vertebrates with hair or fur. Points: 1, Item: Milk - nurse young with milk."
```

- Grading: **Per-row rubric**, rubric column `answer`
- Template: `Answer the question accurately.\nQuestion: {{problem}}`
- Output format: `{"answer": "a short free-form answer"}`
- The rubric column holds a checklist with point values; the student never sees it.

## 3. Per-row JSON rubric (ResearchRubrics style)

```csv
domain,prompt,rubrics
biology,"Explain how a cell membrane controls what enters and leaves a cell.","[{""criterion"":""Membrane structure"",""weight"":1,""axis"":""accuracy""},{""criterion"":""Transport mechanisms"",""weight"":1,""axis"":""accuracy""}]"
```

- Grading: **Per-row rubric**, rubric column `rubrics`
- Template: `Domain: {{domain}}.\n{{taxonomy}}, solve this problem with the taxonomy of relevant rules: {{prompt}}.`
- Output format: `{"answer": "a complete, detailed answer", "cited_rules": "list of rule numbers used", "explanation": "a brief explanation"}`
- Remember to double the quotes inside JSON when writing CSV by hand.

## 4. Optional sample answers

Add a `sample_answer` column (see `data/research-with-samples.csv`) and select it
as the **sample answer column**. It helps the rewriter see what good looks like
and is hidden from the student.

## 5. Global rubric (same criteria for every row)

CSV needs only input columns:

```csv
ticket
"My order never arrived and nobody replied."
```

Rubric box example:

```
1. Apologizes once, sincerely, without over-apologizing.
2. States a concrete next step with a timeframe.
3. Under 120 words, no jargon.
4. Never promises a refund unless the ticket asks for one.
```

- Grading: **Global rubric**
- Template: `Write a support reply.\nTicket: {{ticket}}`
- Output format: `{"answer": "the reply text"}`

## Quick sanity check before upload

- Header present, no blank header names, no duplicated names.
- 20+ data rows, mostly distinct.
- Placeholders in the template match header names exactly.
- No grading column referenced in the template.
- Multi-line cells are quoted.
