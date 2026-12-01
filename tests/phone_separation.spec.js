const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');

test.describe('Telefonnummern-Trennung (Versorger 0231 97889791 vs. Vertrieb 0231 97889792)', () => {
    const versorgerFiles = [
        'index.html',
        'oekostrom.html',
        'waermestrom.html',
        'oekogas.html',
        'erdgas.html',
        'photovoltaik.html',
        'sektorenkopplung.html',
        'service.html',
        'nachhaltigkeit-co2.html',
        'gewerbekunden.html',
        'karriere.html',
        'ueber-uns.html',
        'partner-werden.html',
        'kontakt.html',
        'cookie-einstellungen.html',
        'cookie-richtlinie.html'
    ];

    const vertriebFiles = [
        'partner.html',
        'vertriebspartner.html',
        'agenturen.html',
        'produktgeber.html',
        'b2b-portal.html',
        'vertriebspartner-portal.html',
        'onboarding.html',
        'energie-audits.html'
    ];

    test('1. Versorgerseiten & Unterseiten nutzen konsequent 0231 97889791 und niemals 0231 97889792 / 39989390', () => {
        versorgerFiles.forEach(file => {
            const filePath = path.join(rootDir, file);
            expect(fs.existsSync(filePath), `File ${file} exists`).toBe(true);
            const content = fs.readFileSync(filePath, 'utf8');

            expect(content).toContain('0231 97889791');
            expect(content).toContain('tel:023197889791');

            expect(content).not.toContain('39989390');
            expect(content).not.toContain('39989392');
            expect(content).not.toContain('97889792');
        });
    });

    test('2. i18n Translations (i18n.js & public/i18n.js) enthalten Versorger-Nummer 0231 97889791 und sind identisch', () => {
        const rootI18n = fs.readFileSync(path.join(rootDir, 'i18n.js'), 'utf8');
        const publicI18n = fs.readFileSync(path.join(rootDir, 'public/i18n.js'), 'utf8');

        [rootI18n, publicI18n].forEach(content => {
            expect(content).toContain('0231 97889791');
            expect(content).not.toContain('39989390');
            expect(content).not.toContain('39989392');
            expect(content).not.toContain('97889792');
        });

        expect(rootI18n).toBe(publicI18n);
    });

    test('3. Vertriebsseiten (partner.html, B2B-Unterseiten) nutzen 0231 97889792 in Topbar / Schema / FAB', () => {
        vertriebFiles.forEach(file => {
            const filePath = path.join(rootDir, file);
            expect(fs.existsSync(filePath), `File ${file} exists`).toBe(true);
            const content = fs.readFileSync(filePath, 'utf8');

            expect(content).toContain('tel:023197889792');
            expect(content).toContain('0231 97889792');
            expect(content).not.toContain('39989390');
            expect(content).not.toContain('39989392');
        });
    });

    test('4. partner.html hat 0231 97889792 in Schema, Topbar und FAB (inkl. WhatsApp)', () => {
        const content = fs.readFileSync(path.join(rootDir, 'partner.html'), 'utf8');
        expect(content).toContain('"telephone": "0231 97889792"');
        expect(content).toContain('<a href="tel:023197889792" class="topbar-contact">T 0231 97889792</a>');
        expect(content).toContain('<span class="fab-tooltip">0231 97889792</span>');
        expect(content).toContain('href="https://wa.me/4923197889792"');
        expect(content).not.toContain('39989390');
        expect(content).not.toContain('97889791');
    });

    test('5. index.html hat 0231 97889791 in Schema und FAB', () => {
        const content = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
        expect(content).toContain('"telephone": "0231 97889791"');
        expect(content).toContain('tel:023197889791');
        expect(content).toContain('<span class="fab-tooltip">0231 97889791</span>');
        expect(content).not.toContain('39989390');
        expect(content).not.toContain('97889792');
    });

    test('6. impressum.html & datenschutz.html haben saubere Trennung von Vertrieb (92) und Versorger (91)', () => {
        ['impressum.html', 'datenschutz.html'].forEach(file => {
            const content = fs.readFileSync(path.join(rootDir, file), 'utf8');
            expect(content).toContain('0231 97889791');
            expect(content).toContain('tel:023197889791');
            expect(content).toContain('Telefon: 0231 97889792 (Vertrieb &amp; Zentrale) | 0231 97889791 (Kundenservice Versorger)');
            expect(content).not.toContain('39989390');
            expect(content).not.toContain('39989392');
        });
    });
});
