#!/usr/bin/env node
// Stands in for the claude client in tests/review.test.mjs.
console.log(JSON.stringify({type:"system",subtype:"init",model:"claude-stub"}));
console.log(JSON.stringify({type:"result",subtype:"success",result:"done",usage:{input_tokens:5}}));
