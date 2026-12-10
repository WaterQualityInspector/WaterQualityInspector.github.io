(function () {
    'use strict';

    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

    // Theme toggle (initial theme is set by the inline script in <head>)
    const root = document.documentElement;
    const themeBtn = document.querySelector('.theme-toggle');
    const setTheme = (theme) => {
        root.dataset.theme = theme;
        try { localStorage.setItem('theme', theme); } catch (e) {}
        if (themeBtn) {
            themeBtn.textContent = theme === 'dark' ? 'Light' : 'Dark';
            themeBtn.setAttribute('aria-label', theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
        }
    };
    if (themeBtn) {
        const isLight = root.dataset.theme === 'light';
        themeBtn.textContent = isLight ? 'Dark' : 'Light';
        themeBtn.setAttribute('aria-label', isLight ? 'Switch to dark mode' : 'Switch to light mode');
        themeBtn.addEventListener('click', () => setTheme(root.dataset.theme === 'dark' ? 'light' : 'dark'));
    }

    // Reveal sections as they scroll into view
    if (!reduceMotion && 'IntersectionObserver' in window) {
        const items = document.querySelectorAll('.block h2, .points > li, .rows > li, .timeline, .chips, .contact .cta');
        const observer = new IntersectionObserver((entries) => {
            entries.forEach((entry) => {
                if (!entry.isIntersecting) return;
                const el = entry.target;
                el.classList.add('in');
                observer.unobserve(el);
                // hand hover transitions back to the normal styles once the fade is done
                setTimeout(() => {
                    el.classList.remove('reveal', 'in');
                    el.style.transitionDelay = '';
                }, 1000);
            });
        }, { threshold: 0.1 });
        items.forEach((el) => {
            el.style.transitionDelay = (Array.from(el.parentElement.children).indexOf(el) % 4) * 60 + 'ms';
            el.classList.add('reveal');
            observer.observe(el);
        });
    }
})();
