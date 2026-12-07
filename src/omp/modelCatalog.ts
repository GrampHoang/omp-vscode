import * as vscode from "vscode";

interface ModelRow {
  provider: string;
  id: string;
  name: string;
  role?: string;
  roles?: {role: string; label: string; auto?: boolean}[];
  thinking?: string[];
  thinkingLevel?: string;
  overContext?: boolean;
  current?: boolean;
}
type ModelItem = vscode.QuickPickItem & {row?: ModelRow; search?: boolean; roles?: boolean};

/** The caller binds call() to the originating session, identity and generation. */
export async function pickModel(call: <T>(command: {type:string; [key:string]:unknown})=>Promise<T>, availableOnly=false): Promise<boolean> {
  let query = "";
  for (;;) {
    let rows:ModelRow[], recent=0, total:number;
    if (availableOnly) {
      // Older servers can supply plain model discovery without a ranked picker.
      // This is a deliberate user action, never a retry following an uncertain write.
      const {models}=await call<{models:Pick<ModelRow,'provider'|'id'|'name'>[]}>({type:"get_available_models"});
      if(!models.length){
        void vscode.window.showInformationMessage("OMP reports no available models.");
        return false;
      }
      const state=await call<{model?:{provider:string;id:string}}>({type:"get_state"});
      rows=models.map(({provider,id,name})=>({provider,id,name,current:state.model?.provider===provider&&state.model.id===id}));
      total=rows.length;
    } else {
      ({rows,recent,total}=await call<{rows:ModelRow[];recent:number;total:number}>({type:"get_model_picker",query}));
    }
    const items: ModelItem[] = [];
    for (const [i,row] of rows.entries()) {
      if (recent && (i === 0 || i === recent)) {
        items.push({label: i ? "Other models" : "Recent",kind:vscode.QuickPickItemKind.Separator});
      }
      items.push({
        row,
        label: row.role ? `@${row.role} — ${row.name}` : row.name || row.id,
        detail: `${row.provider}/${row.id}`,
        description: [
          ...(row.current ? ["Current"] : []),
          ...(row.roles ?? []).map(r=>r.auto ? `${r.label} (auto)` : r.label),
          row.thinkingLevel,
          row.overContext ? "Context exceeds model window" : undefined,
        ].filter(Boolean).join(" · "),
      });
    }
    if(!availableOnly)items.push({label:"Search all OMP models…", search:true}, {label:"Browse quick roles", roles:true});
    const item = await vscode.window.showQuickPick(items, {
      title:"OMP session model", placeHolder: rows.length ? `Showing ${rows.length} of ${total} matches` : "No matching models available",
      matchOnDescription:true, matchOnDetail:true,
    });
    if (!item) return false;
    if (item.roles) { query = "@"; continue; }
    if (item.search) {
      const input = await vscode.window.showInputBox({title:"Search OMP model catalog", prompt:"Model, provider/ or @role",value:query});
      if (input === undefined) return false;
      query = input;
      continue;
    }
    const row = item.row;
    if (!row) return false;
    let thinkingLevel = row.role ? row.thinkingLevel : undefined;
    if (row.thinking?.length) {
      const choices = [
        {label:"Keep session thinking level",description:row.thinkingLevel,level:undefined},
        ...row.thinking.map(level=>({label:level,level})),
      ];
      const picked = await vscode.window.showQuickPick(choices, {title:`Thinking level — ${row.name}`});
      if (!picked) return false;
      thinkingLevel = picked.level;
    }
    await call({type:"set_model",provider:row.provider,modelId:row.id,
      ...(row.role ? {role:row.role} : {}), ...(thinkingLevel ? {thinkingLevel} : {})});
    return true;
  }
}
