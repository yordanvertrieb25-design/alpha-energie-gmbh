const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const jwt = require('jsonwebtoken');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const docService = require('../services/documentExtractionService');
const { PrismaClient } = require('@prisma/client');

const ROOT_DIR = path.join(__dirname, '..');
const UPLOADS_DIR = path.join(ROOT_DIR, 'public', 'uploads');
const TEST_PORT = 3099;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

function getAdminToken() {
    const secret = process.env.JWT_SECRET || 'alpha_energie_admin_secret_2026';
    return jwt.sign({ admin: true, test: true }, secret, { expiresIn: '1h' });
}

async function waitForServer(url, timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(url);
            if (res.status < 500) return true;
        } catch {
            // retry
        }
        await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`Test server did not start within ${timeoutMs}ms`);
}

async function runUnitTests() {
    console.log('--- 1. Unit Tests: Helpers & Normalization ---');

    // Path traversal rejection
    assert.strictEqual(docService.resolveSafeUploadPath('/uploads/../../.env'), null, 'Must reject ../ traversal');
    assert.strictEqual(docService.resolveSafeUploadPath('/uploads/%2e%2e/server.js'), null, 'Must reject encoded traversal');
    assert.strictEqual(docService.resolveSafeUploadPath('/other/file.pdf'), null, 'Must reject non-/uploads/ prefix');
    const validPath = docService.resolveSafeUploadPath('/uploads/test-file-123.pdf');
    assert.ok(validPath && validPath.endsWith(path.join('public', 'uploads', 'test-file-123.pdf')), 'Must resolve valid upload path');

    // JSON extraction from fenced markdown
    const parsedFenced = docService.extractJsonObject('Hier ist das Ergebnis:\n```json\n{"companyName":"Muster GmbH","plz":"44379"}\n```');
    assert.deepStrictEqual(parsedFenced, { companyName: 'Muster GmbH', plz: '44379' });
    assert.strictEqual(docService.extractJsonObject('kein json hier'), null);

    // Field normalization
    assert.strictEqual(docService.normalizeStringField('  N/A  '), null);
    assert.strictEqual(docService.normalizeStringField('null'), null);
    assert.strictEqual(docService.normalizeIban('de89 3704 0044 0532 0130 00'), 'DE89 3704 0044 0532 0130 00');
    assert.strictEqual(docService.normalizeGermanDate('1990-05-14'), '14.05.1990');
    assert.strictEqual(docService.normalizeGermanDate('3.4.2028'), '03.04.2028');

    // Payload normalization + expired ID warning
    const norm = docService.normalizeExtractedPayload({
        firstName: 'Max',
        lastName: 'Mustermann',
        birthDate: '1988-02-09',
        idValidUntil: '2020-01-01',
        iban: 'de89370400440532013000',
        bic: ' cobadeffxxx ',
        vatId: 'de 123456789',
        email: 'MAX@Example.DE',
        additionalFields: { Zaehlernummer: '1EMH0012345', Leer: 'null' },
        warnings: ['Leicht unscharf']
    }, 'AUSWEIS_VORNE');

    assert.strictEqual(norm.fields.fullName, 'Max Mustermann');
    assert.strictEqual(norm.fields.birthDate, '09.02.1988');
    assert.strictEqual(norm.fields.idValidUntil, '01.01.2020');
    assert.strictEqual(norm.fields.iban, 'DE89 3704 0044 0532 0130 00');
    assert.strictEqual(norm.fields.bic, 'COBADEFFXXX');
    assert.strictEqual(norm.fields.vatId, 'DE123456789');
    assert.strictEqual(norm.fields.email, 'max@example.de');
    const parsedJson = JSON.parse(norm.extractedJson);
    assert.strictEqual(parsedJson.additionalFields.Zaehlernummer, '1EMH0012345');
    assert.strictEqual(parsedJson.additionalFields.Leer, undefined);
    assert.ok(parsedJson.warnings.some((w) => /abgelaufen/i.test(w)), 'Should automatically warn about expired document');

    // Regex fallback test
    const fallback = docService.extractTextFallback(
        'Firma: Test Energie GmbH\nName: Erika Musterfrau\nGeburtsdatum: 12.03.1985\n44379 Dortmund\nUSt-ID: DE987654321\nSteuernummer: 314/5678/1234\nIBAN: DE89 3704 0044 0532 0130 00\nBIC: COBADEFFXXX\nE-Mail: erika@test-energie.de\nTelefon: +49 231 123456',
        'GEWERBESCHEIN',
        'gewerbe.txt'
    );
    assert.strictEqual(fallback.fields.companyName, 'Test Energie GmbH');
    assert.strictEqual(fallback.fields.vatId, 'DE987654321');
    assert.strictEqual(fallback.fields.plz, '44379');
    assert.strictEqual(fallback.fields.city, 'Dortmund');
    assert.strictEqual(fallback.fields.iban, 'DE89 3704 0044 0532 0130 00');
    assert.strictEqual(fallback.fields.bic, 'COBADEFFXXX');
    assert.strictEqual(fallback.fields.email, 'erika@test-energie.de');

    console.log('✓ Unit tests passed');
}

async function runIntegrationTests() {
    console.log('--- 2. Integration Tests: Live Server + Gemini Extraction + DB ---');
    const prisma = new PrismaClient();
    const token = getAdminToken();
    const createdExtractionIds = [];
    const createdAppIds = [];
    const filesToCleanup = [];

    const serverProc = spawn(process.execPath, ['server.js'], {
        cwd: ROOT_DIR,
        env: { ...process.env, PORT: String(TEST_PORT) },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    let serverLogs = '';
    serverProc.stdout.on('data', (d) => { serverLogs += d.toString(); });
    serverProc.stderr.on('data', (d) => { serverLogs += d.toString(); });

    try {
        await waitForServer(`${BASE_URL}/api/admin/document-extractions`);

        // Verify auth protection
        const unauthRes = await fetch(`${BASE_URL}/api/admin/document-extractions`);
        assert.strictEqual(unauthRes.status, 401, 'Admin document-extractions endpoint must require auth');

        // Build synthetic Gewerbeschein text document (works reliably with live Gemini text extraction!)
        const gewerbeText = [
            'Gewerbe-Anmeldung (GewA 1)',
            'Ausstellende Behörde: Stadt Dortmund - Ordnungsamt',
            'Firmenname: Helios Solar Vertriebs GmbH',
            'Rechtsform: GmbH',
            'Handelsregister: HRB 39999 Amtsgericht Dortmund',
            'Inhaber / Geschäftsführer: Lukas Beispielmann',
            'Geburtsdatum: 15.07.1986',
            'Geburtsort: Bochum',
            'Staatsangehörigkeit: deutsch',
            'Anschrift: Alter Hellweg 50, 44379 Dortmund, Deutschland',
            'Angemeldete Tätigkeit: Vermittlung von Strom- und Gasverträgen sowie Energiedienstleistungen',
            'Datum des Beginns: 01.02.2026',
            'Steuernummer: 314/5999/1234',
            'USt-IdNr.: DE345678912',
            'Finanzamt: Dortmund-West',
            'IBAN: DE89 3704 0044 0532 0130 00',
            'BIC: COBADEFFXXX',
            'Bank: Commerzbank Dortmund',
            'E-Mail: lukas@helios-solar-beispiel.de',
            'Telefon: 0231 55566677'
        ].join('\n');

        // 1) Test automatic trigger via POST /api/partner/stammdaten/new
        const formData = new FormData();
        formData.append('salutation', 'Herr');
        formData.append('firstName', 'Lukas');
        formData.append('lastName', 'Beispielmann');
        formData.append('email', 'lukas@helios-solar-beispiel.de');
        formData.append('phone', '0231 55566677');
        formData.append('experience', 'Integrationstest');
        formData.append(
            'tradeLicense',
            new Blob([gewerbeText], { type: 'text/plain' }),
            'test-gewerbeanmeldung.txt'
        );

        const submitRes = await fetch(`${BASE_URL}/api/partner/stammdaten/new`, {
            method: 'POST',
            body: formData
        });
        assert.strictEqual(submitRes.status, 200, `Stammdaten submit failed: ${serverLogs}`);
        const submitJson = await submitRes.json();
        assert.strictEqual(submitJson.success, true);
        assert.strictEqual(submitJson.extractedDocumentsCount, 1, 'Expected 1 auto-enqueued document extraction');
        const appId = submitJson.data.id;
        createdAppIds.push(appId);

        // Poll until background extraction finishes
        let extractedRow = null;
        const deadline = Date.now() + 45000;
        while (Date.now() < deadline) {
            const listRes = await fetch(`${BASE_URL}/api/admin/document-extractions?partnerApplicationId=${appId}`, {
                headers: { Authorization: `Bearer ${token}` }
            });
            assert.strictEqual(listRes.status, 200);
            const listJson = await listRes.json();
            assert.strictEqual(listJson.success, true);
            assert.ok(listJson.data.length >= 1, 'Extraction row should exist in DB immediately');
            extractedRow = listJson.data[0];
            if (extractedRow.storedFileName && !filesToCleanup.includes(extractedRow.storedFileName)) {
                filesToCleanup.push(extractedRow.storedFileName);
            }
            if (!createdExtractionIds.includes(extractedRow.id)) {
                createdExtractionIds.push(extractedRow.id);
            }
            if (extractedRow.status !== 'PROCESSING') break;
            await new Promise((r) => setTimeout(r, 1000));
        }

        assert.ok(extractedRow, 'Extracted row must be present');
        console.log(`  Extraction status: ${extractedRow.status}, model: ${extractedRow.aiModel}, company: ${extractedRow.companyName}`);
        assert.strictEqual(extractedRow.status, 'COMPLETED', `Extraction did not complete: ${extractedRow.errorMessage}`);
        assert.strictEqual(extractedRow.documentType, 'GEWERBESCHEIN');
        assert.ok(/Helios Solar/i.test(extractedRow.companyName || ''), `Expected companyName to contain Helios Solar, got: ${extractedRow.companyName}`);
        assert.strictEqual(extractedRow.plz, '44379');
        assert.strictEqual(extractedRow.city, 'Dortmund');
        assert.ok(extractedRow.iban && extractedRow.iban.replace(/\s+/g, '') === 'DE89370400440532013000');

        // 2) Verify GET /api/admin/data includes documentExtractions summary
        const adminDataRes = await fetch(`${BASE_URL}/api/admin/data`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        assert.strictEqual(adminDataRes.status, 200);
        const adminDataJson = await adminDataRes.json();
        const foundApp = adminDataJson.data.applications.find((a) => a.id === appId);
        assert.ok(foundApp, 'Partner application must appear in /api/admin/data');
        assert.ok(Array.isArray(foundApp.documentExtractions) && foundApp.documentExtractions.length === 1);

        // 3) Verify apply-to-partner copies empty extracted fields onto PartnerApplication
        const applyRes = await fetch(`${BASE_URL}/api/admin/document-extractions/${extractedRow.id}/apply-to-partner`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ overwriteExisting: false })
        });
        assert.strictEqual(applyRes.status, 200);
        const applyJson = await applyRes.json();
        assert.strictEqual(applyJson.success, true);
        assert.ok(applyJson.appliedFields.includes('companyName'), `Expected companyName in appliedFields: ${applyJson.appliedFields}`);
        assert.ok(/Helios Solar/i.test(applyJson.data.companyName || ''));

        // 4) Verify public B2B upload endpoint
        const b2bForm = new FormData();
        b2bForm.append('source', 'B2B_PORTAL');
        b2bForm.append('documentType', 'LASTGANG');
        b2bForm.append(
            'file',
            new Blob(['Datum;Uhrzeit;kW\n01.01.2026;00:15;42.5\n01.01.2026;00:30;45.1\nFirma: B2B Test AG\n44137 Dortmund\n'], { type: 'text/csv' }),
            'test-lastgang.csv'
        );
        const b2bRes = await fetch(`${BASE_URL}/api/public/document-upload`, {
            method: 'POST',
            body: b2bForm
        });
        assert.strictEqual(b2bRes.status, 200);
        const b2bJson = await b2bRes.json();
        assert.strictEqual(b2bJson.success, true);
        assert.strictEqual(b2bJson.data.source, 'B2B_PORTAL');
        createdExtractionIds.push(b2bJson.data.id);
        if (b2bJson.data.storedFileName) filesToCleanup.push(b2bJson.data.storedFileName);

        // Wait briefly for background extraction on B2B CSV
        const b2bDeadline = Date.now() + 30000;
        let b2bRow = null;
        while (Date.now() < b2bDeadline) {
            const r = await fetch(`${BASE_URL}/api/admin/document-extractions`, {
                headers: { Authorization: `Bearer ${token}` }
            });
            const j = await r.json();
            b2bRow = j.data.find((x) => x.id === b2bJson.data.id);
            if (b2bRow && b2bRow.status !== 'PROCESSING') break;
            await new Promise((res) => setTimeout(res, 800));
        }
        assert.ok(b2bRow && b2bRow.status === 'COMPLETED', `B2B extraction failed: ${b2bRow?.errorMessage}`);
        console.log(`  B2B CSV status: ${b2bRow.status}, model: ${b2bRow.aiModel}, summary: ${b2bRow.summary}`);

        // 5) Verify DELETE endpoint removes record
        const delRes = await fetch(`${BASE_URL}/api/admin/document-extractions/${b2bJson.data.id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` }
        });
        assert.strictEqual(delRes.status, 200);
        const idx = createdExtractionIds.indexOf(b2bJson.data.id);
        if (idx !== -1) createdExtractionIds.splice(idx, 1);

        console.log('✓ Integration tests passed');
    } finally {
        serverProc.kill('SIGTERM');

        // Cleanup test DB rows
        for (const id of createdExtractionIds) {
            await prisma.documentExtraction.deleteMany({ where: { id } }).catch(() => {});
        }
        for (const id of createdAppIds) {
            await prisma.partnerApplication.deleteMany({ where: { id } }).catch(() => {});
        }
        await prisma.$disconnect();

        // Cleanup uploaded test files
        for (const fname of filesToCleanup) {
            const fpath = path.join(UPLOADS_DIR, fname);
            if (fs.existsSync(fpath)) {
                fs.unlinkSync(fpath);
            }
        }
    }
}

(async () => {
    try {
        await runUnitTests();
        await runIntegrationTests();
        console.log('\nALL DOCUMENT EXTRACTION TESTS PASSED!');
        process.exit(0);
    } catch (err) {
        console.error('\nTEST FAILED:', err);
        process.exit(1);
    }
})();
