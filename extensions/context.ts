import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { emitContext } from "../src/context.mjs";

export default function(pi: ExtensionAPI) {
  const session=process.env.FACTORY_CONTEXT_SESSION;
  if(!session)return;
  pi.registerTool({
    name:"factory_context",
    label:"Factory context",
    description:"Optional task-aware code navigation; check runs configured checks on the full candidate; check-log retrieves diagnostic output: focus, files, search, refs (lexical), symbols (declarations), symbol (exact name excerpt), outline (path; declarations with line numbers in one file, then read ranges), tests (candidate tests), read (path, start, lines; optional column, 1-based UTF-16, returns a bounded window around that column of long lines), neighbors (snapshot imports), expand, evidence, remember, link, links. Search defaults to working set; all=true searches the whole repository. Direct reads unrestricted within repo. Record lists may be returned as {fields,each,rows}: each row lists the fields in order, each applies to every row, and a trailing object in a row holds its extra keys. Use native tools whenever more appropriate.",
    parameters:Type.Object({
      action:Type.String(),query:Type.Optional(Type.String()),path:Type.Optional(Type.String()),
      all:Type.Optional(Type.Boolean()),limit:Type.Optional(Type.Integer()),start:Type.Optional(Type.Integer()),
      lines:Type.Optional(Type.Integer()),column:Type.Optional(Type.Integer()),depth:Type.Optional(Type.Integer()),direction:Type.Optional(Type.String()),
      statement:Type.Optional(Type.String()),backend:Type.Optional(Type.String()),kind:Type.Optional(Type.String()),from:Type.Optional(Type.String()),to:Type.Optional(Type.String()),relation:Type.Optional(Type.String())
    }),
    async execute(_id,params,signal){
      if(signal?.aborted)throw Error("Cancelled");
      const {action,...args}=params;
      const text=action==='check'?JSON.stringify(await (await import('../src/context-check.mjs')).invokeContextCheck(session,args.query,signal)):emitContext(session,action,args);
      return {content:[{type:"text",text}],details:{}};
    }
  });
}
