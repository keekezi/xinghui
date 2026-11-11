"""星绘本机助手。运行本文件打开窗口，--verify <交付目录> 可独立核验打印交接。"""
import argparse
import json
from pathlib import Path
import queue
import threading
from desktop_api import DesktopClient, PRODUCTION, verify_handoff


def selection_indices(path, project_id, approved):
    if Path(path).stat().st_size > 64*1024:
        raise ValueError("选片清单超过 64KiB")
    data=json.loads(Path(path).read_text("utf-8-sig"))
    if data.get("schema")!="xinghui.selection/v1" or data.get("project_id")!=project_id:
        raise ValueError("请选择当前项目的 V1 选片清单")
    ids=data.get("job_ids")
    if not isinstance(ids,list) or not 1<=len(ids)<=100 or not all(isinstance(i,str) for i in ids) or len(set(ids))!=len(ids):
        raise ValueError("选片清单需要 1–100 个不同的任务编号")
    available={job["id"]:i for i,job in enumerate(approved)}
    if any(i not in available for i in ids):
        raise ValueError("清单包含当前项目列表之外或尚未通过审片的版本")
    return [available[i] for i in ids]


def launch(origin):
    import tkinter as tk
    from tkinter import ttk, filedialog, messagebox
    client=DesktopClient(origin)
    root=tk.Tk()
    root.title("星绘 · 门店上传与交付")
    root.geometry("790x600")
    panel=ttk.Frame(root,padding=18)
    panel.pack(fill="both",expand=True)
    panel.columnconfigure(1,weight=1)
    ttk.Label(panel,text="星绘门店助手",font=("Microsoft YaHei",18,"bold")).grid(row=0,column=0,sticky="w",columnspan=3)
    ttk.Label(panel,text=origin).grid(row=1,column=0,sticky="w",columnspan=3)
    email=ttk.Entry(panel)
    password=ttk.Entry(panel,show="●")
    for row,(label,entry) in enumerate((("账号邮箱",email),("密码",password)),start=2):
        ttk.Label(panel,text=label).grid(row=row,column=0,sticky="w",pady=4)
        entry.grid(row=row,column=1,sticky="ew",padx=6)
    tenants=ttk.Combobox(panel,state="readonly")
    projects=ttk.Combobox(panel,state="readonly")
    for row,(label,box) in enumerate((("门店",tenants),("项目",projects)),start=4):
        ttk.Label(panel,text=label).grid(row=row,column=0,sticky="w",pady=4)
        box.grid(row=row,column=1,sticky="ew",padx=6)
    listbox=tk.Listbox(panel,selectmode=tk.EXTENDED,exportselection=False)
    ttk.Label(panel,text="已通过审片 · Ctrl 或 Shift 多选").grid(row=7,column=0,columnspan=3,sticky="w")
    listbox.grid(row=8,column=0,columnspan=3,sticky="nsew",pady=6)
    panel.rowconfigure(8,weight=1)
    actions=ttk.Frame(panel)
    actions.grid(row=9,column=0,columnspan=3,sticky="w")
    status=tk.StringVar(value="登录后选择门店与项目。")
    ttk.Label(panel,textvariable=status,wraplength=750).grid(row=10,column=0,columnspan=3,sticky="w",pady=8)
    eventq=queue.Queue()
    state={"busy":False,"tenants":[],"projects":[],"jobs":[],"selection":[]}

    def execute(fn, success):
        if state["busy"]:
            return
        state["busy"]=True
        status.set("正在处理…")
        tenants.configure(state="disabled"); projects.configure(state="disabled")
        def worker():
            try:
                result=fn()
                eventq.put(("result",success,result))
            except Exception as exc:
                eventq.put(("error",None,str(exc)))
        threading.Thread(target=worker,daemon=True).start()

    def check_events():
        while not eventq.empty():
            kind,fn,value=eventq.get_nowait()
            if kind=="progress":
                status.set(value)
                continue
            state["busy"]=False
            tenants.configure(state="readonly"); projects.configure(state="readonly")
            if kind=="error":
                status.set(value); messagebox.showerror("操作未完成",value)
            else:
                try:
                    fn(value)
                except Exception as exc:
                    status.set(str(exc))
        root.after(100,check_events)

    def active_project():
        i=projects.current()
        if i < 0 or i >= len(state["projects"]):
            raise ValueError("请先在网页工作台创建项目，然后选择该项目。")
        return state["projects"][i]["id"]

    def update_jobs(rows):
        state["jobs"]=rows; state["selection"]=[]
        listbox.delete(0,tk.END)
        for r in rows:
            listbox.insert(tk.END, f'{r["filename"]}  ·  {r["style_name"]}  ·  {r["id"][:8]}')
        status.set(f"此项目可见 {len(rows)} 个已通过版本。")

    def refresh(*_):
        if projects.current()<0:
            update_jobs([])
            return
        project=active_project()
        update_jobs([])
        execute(lambda:client.approved(project),update_jobs)

    def update_projects(rows):
        state["projects"]=rows
        projects.configure(values=[r["name"]+" · "+r["id"][:8] for r in rows])
        projects.set("")
        if rows: projects.current(0)
        refresh()

    def switch(*_):
        i=tenants.current()
        if i<0 or state["busy"]: return
        tenant=state["tenants"][i]["id"]
        state["projects"]=[]; projects.set(""); update_jobs([])
        def load():
            client.switch(tenant)
            return client.request("/projects")["projects"]
        execute(load,update_projects)

    def connected(session):
        state["tenants"]=session["tenants"]
        tenants.configure(values=[t["name"]+" · "+t["id"][:8] for t in session["tenants"]])
        active=session.get("active_tenant") or {}
        for i,t in enumerate(session["tenants"]):
            if t["id"]==active.get("id"): tenants.current(i); break
        switch()

    def login():
        if state["busy"]: return
        username,pwd=email.get().strip(),password.get()
        password.delete(0,tk.END)
        if not username or not pwd:
            status.set("请填写邮箱与密码。"); return
        state["tenants"]=[]; state["projects"]=[]
        tenants.configure(values=[]); projects.configure(values=[])
        tenants.set(""); projects.set(""); update_jobs([])
        execute(lambda:client.login(username,pwd),connected)

    def upload():
        if state["busy"] or projects.current()<0: return
        project=active_project()
        paths=filedialog.askopenfilenames(title="选择 JPEG、PNG 或 WebP",filetypes=[("照片","*.jpg *.jpeg *.png *.webp")])
        if not paths: return
        def run():
            for i,p in enumerate(paths,1):
                def progress(n,total):
                    eventq.put(("progress",None,f"{i}/{len(paths)} · {Path(p).name} · 已确认 {int(n*100/total)}%"))
                client.upload(project,p,progress)
            return f"{len(paths)} 张原片已确认入库。可在网页工作台提交修图。"
        execute(run,status.set)

    def import_selection():
        if state["busy"] or projects.current()<0: return
        path=filedialog.askopenfilename(title="导入选片系统的 JSON 清单",filetypes=[("JSON","*.json")])
        if not path: return
        try:
            indices=selection_indices(path,active_project(),state["jobs"])
            listbox.selection_clear(0,tk.END)
            for i in indices: listbox.selection_set(i)
            state["selection"]=indices
            status.set(f"清单已核对，共 {len(indices)} 个已审片版本。")
        except (OSError, ValueError, TypeError) as exc: messagebox.showerror("选片清单无效",str(exc))

    def deliver():
        if state["busy"] or projects.current()<0: return
        project=active_project(); selected=list(listbox.curselection())
        indices=state["selection"] if set(state["selection"])==set(selected) else selected
        if not 1<=len(indices)<=100: status.set("请选择 1–100 张已通过照片。"); return
        rows=[state["jobs"][i] for i in indices]
        directory=filedialog.askdirectory(title="选择交付目录")
        if directory:
            execute(lambda:client.handoff(project,rows,directory),lambda p:status.set("交付校验通过："+str(p)))

    def close():
        if state["busy"]:
            if not messagebox.askyesno("退出助手","中止当前操作并退出？服务器已确认的分片可在下次续传。"):
                return
            root.destroy(); return
        if client.csrf:
            execute(client.close,lambda _:root.destroy())
        else:
            root.destroy()

    ttk.Button(panel,text="登录",command=login).grid(row=3,column=2,padx=4)
    ttk.Button(panel,text="刷新已审片",command=refresh).grid(row=5,column=2,padx=4)
    ttk.Button(panel,text="选择原片并续传",command=upload).grid(row=6,column=0,columnspan=3,sticky="w",pady=8)
    ttk.Button(actions,text="导入选片清单",command=import_selection).pack(side="left",padx=3)
    ttk.Button(actions,text="导出打印交付包",command=deliver).pack(side="left",padx=3)
    tenants.bind("<<ComboboxSelected>>",switch); projects.bind("<<ComboboxSelected>>",refresh)
    root.protocol("WM_DELETE_WINDOW",close)
    root.after(100,check_events)
    root.mainloop()


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--origin",default=PRODUCTION)
    parser.add_argument("--verify",metavar="目录")
    args=parser.parse_args()
    if args.verify:
        print(f"交付包通过完整性核验，共 {verify_handoff(args.verify)} 张照片。")
    else:
        launch(args.origin)
