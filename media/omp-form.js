// Input is the host's closed, data-only projection. Never assign incoming HTML to a DOM parser,
// template.innerHTML, or the live document: even ostensibly inert HTML documents can start fetches.
(() => {
  'use strict';
  function render(container, question, onAnswer) {
    const doc = container.ownerDocument;
    const el = (tag, text, className) => {
      const node = doc.createElement(tag);
      if (text !== undefined) node.textContent = text;
      if (className) node.className = className;
      return node;
    };
    const template = doc.createElement('template');
    const form = el('form', undefined, 'ui-question-card');
    form.noValidate = true; // Validate explicitly below, including OMP's group/Other rules.
    form.autocomplete = 'off';
    const title = question.title || (question.method === 'ask' ? 'Questions from OMP' : 'OMP form');
    form.setAttribute('aria-label', title);
    const body = el('div', undefined, 'ui-question-options');
    const actions = el('div', undefined, 'ui-question-actions');
    form.append(el('div', 'OMP request', 'ui-question-kicker'), el('div', title, 'ui-question-title'), body, actions);
    template.content.append(form);
    let submitted = false, initialFocus, collect;
    function finish(answer) {
      if (submitted || !container.contains(form)) return;
      submitted = true;
      onAnswer(answer);
    }
    function button(target, text, action, primary = false) {
      const b = el('button', text, `ui-q-btn${primary ? ' primary' : ''}`);
      b.type = action ? 'button' : 'submit';
      if (action) b.addEventListener('click', action);
      target.append(b);
      return b;
    }
    function input(type, name) {
      const control = el('input');
      control.type = type;
      if (name) control.name = name;
      return control;
    }
    function labeled(target, control, caption, choice = false) {
      const label = el('label');
      if (choice) label.append(control, doc.createTextNode(` ${caption}`));
      else label.append(doc.createTextNode(caption), control);
      target.append(label);
      if (!control.disabled && !initialFocus) initialFocus = control;
      return control;
    }
    function group(caption, target = body) {
      const field = el('fieldset', undefined, 'ui-question-options');
      if (caption) field.append(el('legend', caption));
      target.append(field); return field;
    }
    function textField(target, f) {
      const control = f.inputType === 'textarea' ? el('textarea') : input(f.inputType, f.name);
      control.className = 'ui-q-input';
      if (f.name) control.name = f.name;
      if (f.inputType === 'textarea') control.rows = Math.min(Math.max(1, f.rows || 4), 24);
      control.required = f.required === true;
      if (f.inputType === 'password') control.autocomplete = 'new-password';
      if (['number', 'range'].includes(f.inputType)) control.step = f.step || 'any';
      for (const key of ['placeholder','pattern','min','max','minLength','maxLength']) {
        if (f[key] !== undefined) control.setAttribute(key, String(f[key]));
      }
      control.value = f.value;
      labeled(target, control, f.label);
      return () => {
        const value = control.value;
        let error = '';
        if (f.required && !value.trim()) error = 'A response is required.';
        else if (value && f.minLength !== undefined && value.length < f.minLength) error = `Enter at least ${f.minLength} characters.`;
        else if (value && f.maxLength !== undefined && value.length > f.maxLength) error = `Enter no more than ${f.maxLength} characters.`;
        control.setCustomValidity(error);
        return ['number','range'].includes(f.inputType) && value !== '' ? control.valueAsNumber : value;
      };
    }
    function formChoice(target, f) {
      const array = f.multi && f.options.length > 1;
      if (f.select) {
        const select = el('select'); select.multiple = f.multi; select.name = f.name; select.required = f.required;
        for (const o of f.options) {
          const option = el('option', o.label); option.value = o.value; option.disabled = o.disabled;
          option.selected = o.checked && !o.disabled; select.append(option);
        }
        if (!f.multi && !f.options.some(o => o.checked && !o.disabled)) select.selectedIndex = f.options.findIndex(o => !o.disabled);
        labeled(target, select, f.label);
        return () => {
          const values = Array.from(select.selectedOptions).filter(o => !o.disabled).map(o => o.value);
          return array ? values : values[0];
        };
      }
      const field = group(f.label || f.name, target);
      const controls = f.options.map(o => {
        const c = input(f.multi ? 'checkbox' : 'radio', f.name); c.value = o.value; c.disabled = o.disabled;
        c.checked = o.checked && !o.disabled; return labeled(field, c, o.label, true);
      });
      let other, custom;
      if (f.other) {
        other = labeled(field, input(f.multi ? 'checkbox' : 'radio', f.name), 'Other', true);
        custom = input('text'); custom.disabled = true; labeled(field, custom, 'Other text');
        field.addEventListener('change', () => { custom.disabled = !other.checked; });
      }
      return () => {
        const values = [...new Set(controls.filter(c => c.checked && !c.disabled).map(c => c.value))];
        const text = other?.checked ? custom.value.trim() : '';
        if (custom) {
          let error = '';
          if (other.checked && !text) error = 'Enter the Other answer.';
          else if (text && f.options.some(o => o.value === text && o.disabled) && !f.options.some(o => o.value === text && !o.disabled)) error = 'This option is disabled.';
          custom.setCustomValidity(error);
        }
        if (text && !values.includes(text)) values.push(text);
        const enabled = controls.find(c => !c.disabled) || other;
        enabled?.setCustomValidity(f.required && !values.length ? 'Select at least one answer.' : '');
        return array ? values : values[0];
      };
    }
    function formCard(target, f) {
      const field = group(f.label, target); const controls = [f.yes, f.no, 'Skip'].map((label, i) => {
        const control = input('radio', f.name); control.checked = i === 2;
        return labeled(field, control, label, true);
      });
      return () => controls[0].checked ? true : controls[1].checked ? false : undefined;
    }
    // Register on the unclobbered form before adding any control. Untrusted *names* such
    // as "append", "reportValidity" or "submit" must remain ordinary OMP data keys.
    form.addEventListener('submit', event => {
      event.preventDefault(); event.stopPropagation();
      if (submitted || !collect) return;
      const answer = collect();
      if (doc.defaultView.HTMLFormElement.prototype.reportValidity.call(form)) finish(answer);
    });
    form.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === 'Escape') { event.preventDefault(); finish({cancelled:true}); }
      else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && collect) {
        event.preventDefault(); doc.defaultView.HTMLFormElement.prototype.requestSubmit.call(form);
      }
    });
    switch (question.method) {
      case 'confirm':
        body.append(el('p', question.message, 'ui-question-message'));
        initialFocus = button(actions, 'No', () => finish({confirmed:false}));
        button(actions, 'Yes', () => finish({confirmed:true}), true);
        break;
      case 'select': {
        const checked = new Set(question.checkedIndices);
        const choices = question.options.map((option,i) => {
          const marked = i < (question.markableCount ?? question.options.length);
          const b = button(body, option, () => finish({value:option})); b.className = 'ui-q-option';
          if (marked && question.selectionMarker === 'checkbox') {
            b.prepend(doc.createTextNode(checked.has(i) ? '[x] ' : '[ ] '));
          } else if (marked && question.selectionMarker === 'radio') {
            const marker = doc.createTextNode('( ) '); b.prepend(marker);
            b.addEventListener('focus', () => { marker.data = '(*) '; });
            b.addEventListener('blur', () => { marker.data = '( ) '; });
          }
          b.addEventListener('keydown', event => {
            let next;
            switch (event.key) {
              case 'ArrowDown': next = Math.min(i+1, choices.length-1); break;
              case 'ArrowUp': next = Math.max(i-1, 0); break;
              case 'Home': next = 0; break;
              case 'End': next = choices.length-1; break;
              default: return;
            }
            event.preventDefault(); choices[next].focus();
          });
          const description = question.optionDetails?.[i]?.description;
          if (description) b.append(el('span', description, 'ui-question-message'));
          return b;
        });
        initialFocus = choices[question.initialIndex] || choices[0]; break;
      }
      case 'input': case 'editor': {
        const value = textField(body, {inputType: question.method === 'editor' ? 'textarea' : question.secret ? 'password' : 'text', label:question.title, value:question.prefill ?? '', placeholder:question.placeholder});
        collect = () => ({value:value()}); break;
      }
      case 'ask': {
        const rows = question.questions.map((q,i) => {
          const field = group(q.question);
          if (q.header) field.append(el('p', q.header));
          const controls = q.options.map((o,j) => {
            const control = input(q.multi ? 'checkbox' : 'radio', `ask-${i}`); control.value = o.label;
            labeled(field, control, o.label + (q.recommended === j ? ' (recommended)' : ''), true);
            if (o.description) field.append(el('div', o.description, 'ui-question-message'));
            if (o.preview) field.append(el('pre', o.preview));
            return control;
          });
          const custom = labeled(field, input('text'), 'Custom answer');
          if (!q.multi) {
            custom.addEventListener('input', () => { if (custom.value.trim()) for (const c of controls) c.checked = false; });
            for (const c of controls) c.addEventListener('change', () => { if (c.checked) custom.value = ''; });
          }
          return () => {
            const selectedOptions = [...new Set(controls.filter(c => c.checked).map(c => c.value))];
            const customInput = custom.value.trim();
            custom.setCustomValidity(!selectedOptions.length && !customInput ? 'Choose an option or enter a response.' : '');
            return {id:q.id,selectedOptions,...(customInput ? {customInput} : {})};
          };
        });
        collect = () => ({answers:rows.map(read => read())}); break;
      }
      case 'form': {
        const model = question.form, reads = [];
        const sections = [body];
        for (const block of model.blocks) {
          const section = sections[sections.length-1];
          if (block.kind === 'section') {
            sections.push(group(block.label, section));
          } else if (block.kind === 'endSection') {
            sections.pop();
          } else if (block.kind === 'context') {
            section.append(el(block.style === 'pre' ? 'pre' : block.style === 'heading' ? 'h3' : 'p', block.text));
          } else {
            const read = block.kind === 'choice' ? formChoice(section, block) : block.kind === 'card' ? formCard(section, block) : textField(section, block);
            reads.push([block.name, read]);
          }
        }
        for (const [name,value] of model.hidden) {
          const hidden = input('hidden', name); hidden.value = value; body.append(hidden);
        }
        collect = () => {
          const data = Object.assign(Object.create(null), Object.fromEntries(model.hidden));
          for (const [name,read] of reads) {
            const value = read(); if (name && value !== undefined) data[name] = value;
          }
          return {data};
        }; break;
      }
      default: return;
    }
    if (collect) button(actions, 'Submit', null, true);
    const cancel = button(actions, 'Cancel', () => finish({cancelled:true}));
    container.replaceChildren(template.content);
    (initialFocus || cancel).focus({preventScroll:true});
  }
  globalThis.ompForm = Object.freeze({render});
})();
