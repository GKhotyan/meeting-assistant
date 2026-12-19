const ProjectOverview = (() => {
  let view;
  const limit = 10;
  const endpoint = current => '/api/projects/' + current.id + '/overview/history';
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  function localDate(value) { return new Date(value + 'T00:00:00'); }
  function dateValue(date) {
    return [String(date.getFullYear()).padStart(4,'0'),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
  }
  function lastWeek() {
    const end = new Date(); end.setHours(0,0,0,0);
    const start = new Date(end); start.setDate(start.getDate()-6);
    return {start,end};
  }
  async function loadForm(current) {
    const version = current.formRequest = (current.formRequest || 0) + 1;
    current.form = null;
    $('overview-generate').disabled = true;
    const label = $('overview-destination');
    label.className = 'muted';
    label.textContent = '';
    const {start,end}=$('overview-period').value==='custom'
      ?{start:localDate($('overview-start').value),end:localDate($('overview-end').value)}:lastWeek();
    if (!(start <= end)) return;
    end.setDate(end.getDate()+1); end.setHours(0,0,0,0);
    const range = {start:start.toISOString(),end:end.toISOString()};
    try {
      const form = await api('/api/projects/'+current.id+'/overview?' + new URLSearchParams(range));
      if (view !== current || version !== current.formRequest) return;
      const target = form.destination;
      label.textContent = target ? [target.name,target.model,'Reasoning: '+target.effort,target.endpoint,
        form.included+' summaries'].join(' · ') : 'No usable saved summaries for this period.';
      current.form = {...range, formVersion:form.formVersion};
      $('overview-generate').disabled = !!form.included && !form.formVersion;
    } catch (error) {
      if (view === current && version === current.formRequest) feedback(label,error.message,true);
    }
  }
  function updateRange(event) {
    $('overview-feedback').textContent = '';
    const custom = $('overview-period').value === 'custom';
    for (const id of ['overview-start','overview-end']) {
      $(id).disabled = !custom;
      $(id).parentElement.hidden = !custom;
    }
    $('overview-end').min = $('overview-start').value;
    if (view && event?.target !== $('overview-question')) void loadForm(view);
  }
  function open(id) {
    if (view?.id === id) return;
    view = {id,busy:false,page:1,total:0,entries:[],cache:new Map(),expanded:null,listVersion:0};
    $('overview-controls').disabled = false;
    $('overview-form').reset();
    const {start,end} = lastWeek();
    $('overview-start').value = dateValue(start);
    $('overview-end').value = dateValue(end);
    updateRange();
    renderHistory(view);
    void loadHistory(view,1);
  }
  function feedback(element, text, error = false) {
    element.className = error ? 'error' : 'muted';
    element.textContent = text;
  }
  async function loadHistory(current, page) {
    const version = ++current.listVersion;
    current.listBusy = true;
    feedback($('overview-history-feedback'),'Loading history…');
    $('overview-history-retry').hidden = true;
    pagination(current);
    try {
      const result = await api(endpoint(current)+'?page='+page+'&limit='+limit);
      if (view !== current || version !== current.listVersion) return;
      current.entries = result.entries;
      current.page = result.page;
      current.total = result.total;
      if (current.expanded !== 'unsaved' && !current.entries.some(e=>e.id===current.expanded)) current.expanded = null;
      for (const id of current.cache.keys()) if (!current.entries.some(e=>e.id===id)) current.cache.delete(id);
      feedback($('overview-history-feedback'),'');
      renderHistory(current);
    } catch (error) {
      if (view !== current || version !== current.listVersion) return;
      feedback($('overview-history-feedback'),'Could not load history. '+error.message,true);
      $('overview-history-retry').hidden = false;
    } finally {
      if (view === current && version === current.listVersion) { current.listBusy = false; pagination(current); }
    }
  }
  function pagination(current) {
    const pages = Math.max(1,Math.ceil(current.total/limit));
    $('overview-history-pagination').hidden = current.total <= limit;
    $('overview-history-page').textContent = 'Page '+current.page+' of '+pages;
    $('overview-history-previous').disabled = current.listBusy || !!current.deleting || current.page <= 1;
    $('overview-history-next').disabled = current.listBusy || !!current.deleting || current.page >= pages;
  }
  async function copyAnswer(text, target, button) {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else {
        const buffer=node('textarea'); buffer.value=text; buffer.className='clipboard-buffer'; document.body.append(buffer);
        try { buffer.select(); if (!document.execCommand('copy')) throw Error(); }
        finally { buffer.remove(); }
        if (button.isConnected) button.focus();
      }
      if (target.isConnected) feedback(target,'Answer copied.');
    } catch {
      if (target.isConnected) feedback(target,'Could not access the clipboard. Select the answer text to copy it.',true);
    }
  }
  function summaryWarning(unreadable) {
    return 'Could not read saved summaries for: ' + unreadable.map(meeting => meeting.meetingName || 'Meeting').join(', ') + '.';
  }
  function answerBody(entry, current, body) {
    const text=node('div',entry.answer,'overview-answer'); text.setAttribute('role','region'); text.setAttribute('aria-label','Answer');
    const copy=node('button','Copy answer','secondary overview-copy'); copy.type='button';
    const copied=node('p'); copied.setAttribute('role','status');
    copy.onclick=()=>void copyAnswer(entry.answer,copied,copy);
    const coverage=node('p',entry.included+' of '+entry.total+' meetings included','overview-coverage');
    const sources=node('div',undefined,'overview-sources'); sources.setAttribute('aria-label','Source meetings');
    const meetings=new Map(entry.meetings.map(m=>[m.id,m.meetingName||'Meeting']));
    if (entry.meetingIds.length) sources.append(node('span','Sources:'));
    for (const id of entry.meetingIds) {
      if (!meetings.has(id)) continue;
      const link=node('a',meetings.get(id));
      link.href='#meeting/'+id+'/summary?from=project/'+current.id+'/overview';
      sources.append(link);
    }
    body.replaceChildren(text,copy,copied,coverage);
    if (entry.unreadableSummaries?.length) body.append(node('p',summaryWarning(entry.unreadableSummaries),'error'));
    body.append(sources);
  }
  async function expand(current, entry) {
    const id=entry.id || 'unsaved';
    current.expanded=current.expanded===id?null:id;
    renderHistory(current);
    if (!current.expanded || current.cache.has(id) || id==='unsaved') return;
    try {
      const saved=await api(endpoint(current)+'/'+id);
      if (view!==current) return;
      current.cache.set(id,saved);
      if (current.expanded===id) renderHistory(current);
    } catch (error) {
      if (view!==current || current.expanded!==id) return;
      current.detailError={id,message:error.message};
      renderHistory(current);
    }
  }
  async function remove(current, entry) {
    if (current.deleting) return;
    current.deleting=entry.id; current.deleteError=null;
    renderHistory(current);
    try {
      await api(endpoint(current)+'/'+entry.id,'DELETE',{});
      if (view!==current) return;
      current.entries=current.entries.filter(e=>e.id!==entry.id);
      current.cache.delete(entry.id); current.total=Math.max(0,current.total-1); current.confirm=null;
      if (current.expanded===entry.id) current.expanded=null;
      renderHistory(current);
      await loadHistory(current,current.page);
    } catch (error) {
      if (view!==current) return;
      current.deleteError={id:entry.id,message:'Could not delete the saved answer. '+error.message};
    } finally {
      if (view===current) { current.deleting=null; renderHistory(current); }
    }
  }
  function renderHistory(current) {
    if (view!==current) return;
    const rows=[];
    const entries=current.unsaved?[current.unsaved,...current.entries]:current.entries;
    for (const entry of entries) {
      const id=entry.id||'unsaved', expanded=current.expanded===id;
      const row=node('article',undefined,'overview-history-entry'); row.dataset.entryId=id;
      const header=node('div',undefined,'overview-history-header');
      const toggle=node('button',undefined,'overview-history-toggle'); toggle.type='button';
      toggle.setAttribute('aria-expanded',String(expanded)); toggle.setAttribute('aria-controls','answer-'+id);
      const question=node('strong',entry.question);
      const marker=node('span',expanded?'▾ ':'▸ '); marker.setAttribute('aria-hidden','true'); question.prepend(marker);
      const date=node('time',new Intl.DateTimeFormat('en-GB',{dateStyle:'medium',timeStyle:'short'}).format(new Date(entry.createdAt)));
      date.dateTime=entry.createdAt;
      const period=node('span',undefined,'overview-history-period'); period.dataset.start=entry.start; period.dataset.end=entry.end;
      const format=new Intl.DateTimeFormat('en-GB',{dateStyle:'medium'});
      period.textContent='Period: '+format.format(new Date(entry.start))+' – '+format.format(new Date(Date.parse(entry.end)-1));
      period.title='Start: '+entry.start+' · End (exclusive): '+entry.end;
      toggle.append(question,date,period);
      toggle.onclick=()=>{ current.detailError=null; void expand(current,entry); };
      header.append(toggle);
      if (entry.id) {
        const actions=node('div',undefined,'overview-history-delete');
        if (current.confirm===entry.id) {
          actions.append(node('span','Delete this saved answer?'));
          const confirm=node('button',current.deleting===entry.id?'Deleting…':'Delete answer','delete-session'); confirm.type='button';
          const cancel=node('button','Cancel','secondary'); cancel.type='button';
          confirm.disabled=cancel.disabled=!!current.deleting;
          confirm.onclick=()=>void remove(current,entry);
          cancel.onclick=()=>{current.confirm=null;current.deleteError=null;renderHistory(current);};
          actions.append(confirm,cancel);
        } else {
          const button=node('button','Delete','secondary'); button.type='button'; button.disabled=!!current.deleting;
          button.onclick=()=>{current.confirm=entry.id;current.deleteError=null;renderHistory(current);}; actions.append(button);
        }
        header.append(actions);
      } else header.append(node('span','Not saved','error'));
      const body=node('div',undefined,'overview-history-body'); body.id='answer-'+id; body.hidden=!expanded;
      if (expanded) {
        const saved=id==='unsaved'?entry:current.cache.get(id);
        if (saved) answerBody(saved,current,body);
        else if (current.detailError?.id===id) body.append(node('p','Could not open this saved answer. '+current.detailError.message,'error'));
        else body.append(node('p','Loading saved answer…','muted'));
      }
      row.append(header,body);
      if (current.deleteError?.id===entry.id) row.append(node('p',current.deleteError.message,'error overview-history-delete-error'));
      rows.push(row);
    }
    if (!entries.length) rows.push(node('p','No saved answers yet. Ask a question to start your history.','muted'));
    $('overview-history-list').replaceChildren(...rows);
    pagination(current);
  }
  async function generate(event) {
    event.preventDefault();
    const current=view;
    if (!current?.form || current.busy) return;
    const request={...current.form,question:$('overview-question').value};
    current.busy=true; $('overview-controls').disabled=true;
    feedback($('overview-feedback'),'Answering…');
    try {
      const result=await api('/api/projects/'+current.id+'/overview','POST',request);
      if (view!==current) return;
      if (!result.included) {
        if (result.unreadableSummaries?.length) {
          feedback($('overview-feedback'),'No usable saved summaries for this period. ' + summaryWarning(result.unreadableSummaries),true);
        } else feedback($('overview-feedback'),result.total?'No saved summaries for this period.':'No meetings in this period.');
        return;
      }
      if (result.historyEntry) {
        const entry=result.historyEntry;
        current.unsaved=null;
        current.entries=[entry,...(current.page===1?current.entries.filter(e=>e.id!==entry.id):[])].slice(0,limit);
        current.cache.set(entry.id,entry); current.expanded=entry.id; current.total++; current.page=1;
        feedback($('overview-feedback'),''); renderHistory(current);
        await loadHistory(current,1);
      } else {
        current.unsaved=result.unsavedEntry||{...request,...result,id:null,createdAt:new Date().toISOString()};
        current.expanded='unsaved';
        feedback($('overview-feedback'),result.historyWarning||'This answer was not added to history. Copy it before leaving this page.',true);
        renderHistory(current);
      }
    } catch (error) {
      if (view===current) {
        feedback($('overview-feedback'),error.message,true);
        if (error.status === 409) void loadForm(current);
      }
    } finally {
      current.busy=false;
      if (view===current) $('overview-controls').disabled=false;
    }
  }
  function init() {
    $('overview-form').addEventListener('input',updateRange);
    $('overview-form').addEventListener('submit',generate);
    $('overview-history-previous').onclick=()=>void loadHistory(view,view.page-1);
    $('overview-history-next').onclick=()=>void loadHistory(view,view.page+1);
    $('overview-history-retry').onclick=()=>void loadHistory(view,view.page);
  }
  return {init,open};
})();
