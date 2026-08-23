// src/web/static/js/quick-prompt-inject.js
// Quick Prompt Inject — inject predefined prompt templates into chat with one click.
// Skills are loaded from the backend registry (GET /api/skills) and grouped for display.
//
// Integration: app.js calls QuickPromptInject.init(socket, showToast) during startup.
// The init function injects a dropdown into the input-controls-top area.

window.QuickPromptInject = (function () {
    'use strict';

    let socket = null;
    let showToast = null;
    let skills = []; // Populated from backend on init.

    function init(sock, toastFn) {
        socket = sock;
        showToast = toastFn;
        fetchSkills().then(() => {
            // Wait for DOM to stabilize before injecting the prompt menu.
            setTimeout(injectButtons, 100);
        });
    }

    function fetchSkills() {
        return fetch('/api/skills')
            .then(res => {
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return res.json();
            })
            .then(data => {
                skills = data;
            })
            .catch(err => {
                console.warn('[QuickPromptInject] Failed to load skills from backend:', err);
                skills = [];
            });
    }

    function injectButtons() {
        const autoReplyToggle = document.getElementById('auto-reply-toggle');
        if (!autoReplyToggle) return;
        const container = autoReplyToggle.closest('div') || autoReplyToggle.parentElement;
        if (!container || document.getElementById('quick-prompt-menu')) return;

        // If no skills loaded, don't render the menu at all.
        if (!skills.length) return;

        const wrapper = document.createElement('div');
        wrapper.className = 'quick-prompt-menu-wrapper';

        const trigger = document.createElement('button');
        trigger.id = 'quick-prompt-menu';
        trigger.className = 'quick-prompt-menu-trigger';
        trigger.type = 'button';
        trigger.setAttribute('aria-haspopup', 'menu');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.innerHTML = '<span>Quick prompts</span><span class="quick-prompt-menu-chevron" aria-hidden="true"></span>';

        const menu = document.createElement('div');
        menu.className = 'quick-prompt-menu-popover';
        menu.setAttribute('role', 'menu');
        menu.hidden = true;

        const closeMenu = () => {
            menu.hidden = true;
            trigger.setAttribute('aria-expanded', 'false');
            wrapper.classList.remove('is-open');
        };

        const toggleMenu = () => {
            if (menu.hidden) {
                menu.hidden = false;
                trigger.setAttribute('aria-expanded', 'true');
                wrapper.classList.add('is-open');
            } else {
                closeMenu();
            }
        };

        // Group skills by their `group` field, preserving registry order.
        const groups = [];
        let currentGroup = null;
        for (const skill of skills) {
            const groupKey = skill.group || 'default';
            if (!currentGroup || currentGroup.key !== groupKey) {
                currentGroup = { key: groupKey, items: [] };
                groups.push(currentGroup);
            }
            currentGroup.items.push(skill);
        }

        // Render groups with separators between them.
        groups.forEach((group, groupIndex) => {
            if (groupIndex > 0) {
                const separator = document.createElement('div');
                separator.className = 'quick-prompt-menu-separator';
                separator.setAttribute('role', 'separator');
                menu.appendChild(separator);
            }
            group.items.forEach(skill => {
                const itemButton = document.createElement('button');
                itemButton.className = 'quick-prompt-menu-item';
                itemButton.type = 'button';
                itemButton.setAttribute('role', 'menuitem');
                itemButton.textContent = skill.name;
                itemButton.title = skill.description || '';
                itemButton.addEventListener('click', () => {
                    socket.emit('user_text_input', { text: skill.prompt, sender_name: 'System' });
                    showToast(`Injected ${skill.name} prompt`);
                    closeMenu();
                });
                menu.appendChild(itemButton);
            });
        });

        trigger.addEventListener('click', toggleMenu);
        document.addEventListener('click', event => {
            if (!wrapper.contains(event.target)) closeMenu();
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape') closeMenu();
        });

        // Hover tooltip: explains what this control does and where to register new prompts.
        // Hidden via CSS (.is-open) while the menu is open.
        const tooltip = document.createElement('div');
        tooltip.className = 'quick-prompt-tooltip';
        tooltip.setAttribute('role', 'tooltip');
        tooltip.innerHTML =
            '<strong>一键注入预设 Prompt 模板</strong><br>' +
            '点击条目即以 System 消息发送到当前对话。<br>' +
            '新增条目：创建 <code>/skills/{name}/SKILL.md</code>（含 frontmatter），' +
            '在 <code>registry.json</code> 添加路径，刷新页面生效。';

        wrapper.append(trigger, menu, tooltip);
        container.appendChild(wrapper);
    }

    return { init };
})();