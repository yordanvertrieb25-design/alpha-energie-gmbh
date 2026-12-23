const fs = require('fs');
const path = require('path');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024;
const MAX_TEXT_CHARS = 30000;
const UPLOADS_DIR = path.resolve(__dirname, '..', 'public', 'uploads');

const GEMINI_MODELS = Array.from(
    new Set(
        [
            process.env.GEMINI_DOC_EXTRACTION_MODEL,
            'gemini-2.5-flash',
            'gemini-3.8-flash',
            'gemini-flash-latest'
        ].filter(Boolean)
    )
);

const VALID_SOURCES = new Set(['STAMMDATEN', 'B2B_PORTAL', 'ADMIN_UPLOAD']);
const VALID_DOC_TYPES = new Set([
    'GEWERBESCHEIN',
    'AUSWEIS_VORNE',
    'AUSWEIS_HINTEN',
    'HANDELSREGISTER',
    'LASTGANG',
    'SONSTIGES'
]);

const EXT_TO_MIME = {
    '.pdf': 'application/pdf',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.heic': 'image/heic',
    '.heif': 'image/heif',
    '.csv': 'text/csv',
    '.txt': 'text/plain',
    '.json': 'application/json',
    '.xml': 'application/xml'
};

const TEXT_MIME_TYPES = new Set([
    'text/csv',
    'text/plain',
    'application/csv',
    'application/json',
    'application/xml',
    'text/xml',
    'text/tab-separated-values'
]);

const MULTIMODAL_MIME_TYPES = new Set([
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'image/heic',
    'image/heif'
]);

const STRUCTURED_FIELD_KEYS = [
    'detectedDocType',
    'firstName',
    'lastName',
    'fullName',
    'birthDate',
    'birthPlace',
    'nationality',
    'idDocumentNumber',
    'idValidUntil',
    'issuingAuthority',
    'companyName',
    'legalForm',
    'businessActivity',
    'registrationNumber',
    'registrationDate',
    'street',
    'houseNr',
    'plz',
    'city',
    'country',
    'taxId',
    'vatId',
    'taxOffice',
    'iban',
    'bic',
    'bankName',
    'email',
    'phone',
    'summary'
];

function normalizeSource(source) {
    const val = String(source || 'STAMMDATEN').trim().toUpperCase();
    return VALID_SOURCES.has(val) ? val : 'STAMMDATEN';
}

function normalizeDocumentType(docType) {
    const val = String(docType || 'SONSTIGES').trim().toUpperCase();
    return VALID_DOC_TYPES.has(val) ? val : 'SONSTIGES';
}

function resolveSafeUploadPath(fileUrl) {
    if (!fileUrl || typeof fileUrl !== 'string') return null;
    const trimmed = fileUrl.trim();
    if (!trimmed.startsWith('/uploads/')) return null;

    const relativePart = trimmed.slice('/uploads/'.length);
    if (!relativePart || relativePart.includes('\0')) return null;

    let decoded;
    try {
        decoded = decodeURIComponent(relativePart);
    } catch {
        return null;
    }

    if (decoded.includes('..') || path.isAbsolute(decoded)) return null;
    const candidate = path.resolve(UPLOADS_DIR, decoded);
    const uploadsPrefix = UPLOADS_DIR.endsWith(path.sep) ? UPLOADS_DIR : UPLOADS_DIR + path.sep;
    if (!candidate.startsWith(uploadsPrefix)) {
        return null;
    }
    return candidate;
}

function inferMimeType(filePath, providedMimeType) {
    const cleanProvided = String(providedMimeType || '').split(';')[0].trim().toLowerCase();
    if (cleanProvided && cleanProvided !== 'application/octet-stream') {
        if (cleanProvided === 'image/jpg') return 'image/jpeg';
        if (cleanProvided === 'application/vnd.ms-excel') {
            const extCheck = path.extname(filePath || '').toLowerCase();
            if (extCheck === '.csv') return 'text/csv';
        }
        return cleanProvided;
    }
    const ext = path.extname(filePath || '').toLowerCase();
    return EXT_TO_MIME[ext] || 'application/octet-stream';
}

function isTextFile(filePath, mimeType) {
    const ext = path.extname(filePath || '').toLowerCase();
    if (TEXT_MIME_TYPES.has(mimeType)) return true;
    return ['.csv', '.txt', '.json', '.xml', '.tsv'].includes(ext);
}

function isMultimodalFile(mimeType) {
    return MULTIMODAL_MIME_TYPES.has(mimeType);
}

function normalizeStringField(val) {
    if (val === null || val === undefined) return null;
    if (typeof val === 'object' || Array.isArray(val)) return null;
    const str = String(val).replace(/\s+/g, ' ').trim();
    if (!str) return null;
    const lower = str.toLowerCase();
    if (['null', 'undefined', 'n/a', 'na', '-', '--', '—', 'unbekannt', 'nicht angegeben', 'none'].includes(lower)) {
        return null;
    }
    return str;
}

function normalizeIban(val) {
    const cleaned = normalizeStringField(val);
    if (!cleaned) return null;
    const compact = cleaned.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (compact.length < 15 || compact.length > 34) return cleaned.toUpperCase();
    return compact.replace(/(.{4})(?=.)/g, '$1 ');
}

function normalizeGermanDate(val) {
    const cleaned = normalizeStringField(val);
    if (!cleaned) return null;
    const isoMatch = cleaned.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (isoMatch) {
        return `${isoMatch[3]}.${isoMatch[2]}.${isoMatch[1]}`;
    }
    const dotMatch = cleaned.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
    if (dotMatch) {
        return `${dotMatch[1].padStart(2, '0')}.${dotMatch[2].padStart(2, '0')}.${dotMatch[3]}`;
    }
    return cleaned;
}

function extractJsonObject(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;
    let cleaned = rawText.trim();

    // Strip markdown code fences if present
    const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced && fenced[1]) {
        cleaned = fenced[1].trim();
    }

    try {
        const parsed = JSON.parse(cleaned);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    } catch {
        // Fallback: slice first {...} block
    }

    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
        const slice = cleaned.slice(firstBrace, lastBrace + 1);
        try {
            const parsed = JSON.parse(slice);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed;
            }
        } catch {
            return null;
        }
    }
    return null;
}

function normalizeAdditionalFields(rawExtra) {
    if (!rawExtra || typeof rawExtra !== 'object' || Array.isArray(rawExtra)) {
        return {};
    }
    const out = {};
    for (const [k, v] of Object.entries(rawExtra)) {
        const key = normalizeStringField(k);
        if (!key) continue;
        if (v === null || v === undefined) continue;
        if (typeof v === 'object') {
            try {
                const jsonStr = JSON.stringify(v);
                if (jsonStr && jsonStr !== '{}' && jsonStr !== '[]') {
                    out[key] = jsonStr;
                }
            } catch {
                // ignore unserializable
            }
            continue;
        }
        const val = normalizeStringField(v);
        if (val) out[key] = val;
    }
    return out;
}

function normalizeWarnings(rawWarnings) {
    if (!Array.isArray(rawWarnings)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawWarnings) {
        const str = normalizeStringField(item);
        if (str && !seen.has(str)) {
            seen.add(str);
            out.push(str);
        }
    }
    return out;
}

function normalizeExtractedPayload(raw, fallbackDocType = 'SONSTIGES') {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

    const fields = {};
    for (const key of STRUCTURED_FIELD_KEYS) {
        fields[key] = normalizeStringField(src[key]);
    }

    // Specific field normalizations
    fields.birthDate = normalizeGermanDate(fields.birthDate);
    fields.idValidUntil = normalizeGermanDate(fields.idValidUntil);
    fields.registrationDate = normalizeGermanDate(fields.registrationDate);
    fields.iban = normalizeIban(fields.iban);
    fields.bic = fields.bic ? fields.bic.replace(/\s+/g, '').toUpperCase() : null;
    fields.vatId = fields.vatId ? fields.vatId.replace(/\s+/g, '').toUpperCase() : null;
    fields.email = fields.email ? fields.email.toLowerCase() : null;

    if (!fields.fullName && (fields.firstName || fields.lastName)) {
        fields.fullName = [fields.firstName, fields.lastName].filter(Boolean).join(' ').trim() || null;
    } else if (fields.fullName && !fields.firstName && !fields.lastName) {
        const parts = fields.fullName.split(/\s+/).filter(Boolean);
        if (parts.length >= 2) {
            fields.firstName = parts[0];
            fields.lastName = parts.slice(1).join(' ');
        }
    }

    if (!fields.detectedDocType) {
        fields.detectedDocType = normalizeDocumentType(fallbackDocType);
    }

    const additionalFields = normalizeAdditionalFields(src.additionalFields);
    const warnings = normalizeWarnings(src.warnings);

    // Check ID expiry warning automatically if date is parseable
    if (fields.idValidUntil) {
        const m = fields.idValidUntil.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
        if (m) {
            const expiry = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), 23, 59, 59);
            if (!isNaN(expiry.getTime()) && expiry.getTime() < Date.now()) {
                const msg = `Dokument laut Datum abgelaufen (${fields.idValidUntil}).`;
                if (!warnings.includes(msg)) warnings.push(msg);
            }
        }
    }

    const extractedPayload = {
        ...fields,
        additionalFields,
        warnings
    };

    return {
        fields,
        extractedJson: JSON.stringify(extractedPayload)
    };
}

function extractTextFallback(textContent, fallbackDocType = 'SONSTIGES', originalFileName = '') {
    const content = String(textContent || '');
    const clipped = content.slice(0, MAX_TEXT_CHARS);

    const ibanMatch = clipped.match(/\b([A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?)\b/i);
    const bicMatch = clipped.match(/\bBIC[:\s]+([A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?)\b/i);
    const emailMatch = clipped.match(/\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/);
    const phoneMatch = clipped.match(/(?:Tel(?:efon)?|Mobil|Phone|Fon)[:.\s]*(\+?[\d][\d\s/\-()]{6,}\d)/i);
    const vatMatch = clipped.match(/\b(DE\s?\d{9})\b/i);
    const taxMatch = clipped.match(/(?:Steuernummer|St\.?[ \t]*-?[ \t]*Nr\.?|Tax[ \t]*ID)[:. \t]*([\d/ \t-]{8,20})/i);
    const birthMatch = clipped.match(/(?:Geb(?:urtsdatum|\.?)|Born)[:.\s]*(\d{1,2}\.\d{1,2}\.\d{4}|\d{4}-\d{2}-\d{2})/i);
    const plzCityMatch = clipped.match(/\b(\d{5})[ \t]+([A-ZÄÖÜ][A-Za-zÄÖÜäöüß\-]{2,}(?:[ \t]+[A-ZÄÖÜ][A-Za-zÄÖÜäöüß\-]{2,})?)\b/);
    const companyMatch = clipped.match(/(?:Firma|Unternehmen|Company|Betriebsname)[:.\s]+([^\r\n;,]{2,80})/i);
    const nameMatch = clipped.match(/(?:Name|Inhaber|Vorname\s*\/\s*Nachname)[:.\s]+([^\r\n;,]{2,80})/i);
    const regMatch = clipped.match(/\b((?:HRB|HRA|GnR|PR|VR)\s*\d+[A-Z]?)\b/i);
    const legalFormMatch = clipped.match(/\b(GmbH\s*&\s*Co\.?\s*KG|GmbH|UG\s*\(haftungsbeschränkt\)|UG|AG|KG|OHG|GbR|e\.K\.|Einzelunternehmen)\b/i);

    const lines = clipped.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const additionalFields = {};
    const warnings = ['Automatische Regex-Auswertung (KI-Extraktion nicht verfügbar – bitte Werte prüfen).'];

    if (/\.csv$/i.test(originalFileName) || lines.length > 1) {
        additionalFields['Zeilenanzahl'] = String(lines.length);
        const header = lines[0] ? lines[0].slice(0, 180) : '';
        if (header) additionalFields['Erste Zeile / Spalten'] = header;
    }

    const summaryParts = [];
    if (originalFileName) summaryParts.push(`Textdatei "${originalFileName}" ausgewertet`);
    else summaryParts.push('Textdokument ausgewertet');
    if (lines.length > 0) summaryParts.push(`${lines.length} Zeilen erkannt`);
    if (ibanMatch) summaryParts.push('IBAN gefunden');
    if (vatMatch || taxMatch) summaryParts.push('Steuerdaten gefunden');

    return normalizeExtractedPayload(
        {
            detectedDocType: normalizeDocumentType(fallbackDocType),
            fullName: nameMatch ? nameMatch[1].trim() : null,
            companyName: companyMatch ? companyMatch[1].trim() : null,
            legalForm: legalFormMatch ? legalFormMatch[1].trim() : null,
            registrationNumber: regMatch ? regMatch[1].trim() : null,
            birthDate: birthMatch ? birthMatch[1].trim() : null,
            plz: plzCityMatch ? plzCityMatch[1] : null,
            city: plzCityMatch ? plzCityMatch[2] : null,
            taxId: taxMatch ? taxMatch[1].trim() : null,
            vatId: vatMatch ? vatMatch[1].replace(/\s+/g, '').toUpperCase() : null,
            iban: ibanMatch ? ibanMatch[1] : null,
            bic: bicMatch ? bicMatch[1] : null,
            email: emailMatch ? emailMatch[1] : null,
            phone: phoneMatch ? phoneMatch[1].trim() : null,
            summary: summaryParts.join(' · ') + '.',
            additionalFields,
            warnings
        },
        fallbackDocType
    );
}

function buildExtractionPrompt(documentTypeHint, originalFileName) {
    return [
        'Du bist ein präziser Dokumenten-Extraktionsassistent für Alpha Energie GmbH (Deutschland).',
        'Analysiere das hochgeladene Dokument sorgfältig und extrahiere ALLE erkennbaren strukturierten Daten.',
        `Hinweis zum erwarteten Dokumenttyp: ${documentTypeHint || 'SONSTIGES'}.`,
        originalFileName ? `Original-Dateiname: ${originalFileName}.` : '',
        '',
        'Spezialisierung:',
        '- Gewerbeschein / Gewerbeanmeldung (GewA 1): Firma, Betriebsinhaber, Vor-/Nachname, Geburtsdatum, Anschrift (Betriebs-/Privatanschrift), angemeldete Tätigkeit, Rechtsform, Handelsregisternummer, Melde-/Beginndatum, ausstellende Behörde/Gemeinde.',
        '- Handelsregisterauszug: Firma, Rechtsform, HRB/HRA-Nummer, Sitz/Anschrift, Geschäftsführer/Inhaber, Gegenstand, Eintragungsdatum.',
        '- Personalausweis (Vorderseite / Rückseite) oder Reisepass: Vorname, Nachname, Geburtsdatum, Geburtsort, Staatsangehörigkeit, Ausweis-/Dokumentennummer, Gültig bis, Wohnanschrift (Straße, Hausnummer, PLZ, Ort, Land), ausstellende Behörde.',
        '- Steuer- / Bankdokumente: Steuernummer, USt-IdNr., Finanzamt, IBAN, BIC, Bankname, Kontoinhaber.',
        '- Lastgang / B2B-Tabelle / sonstige Dokumente: Alle relevanten Kopfdaten (Firma, Zählernummer, MaLo-ID, Verbrauch, Zeitraum, Lieferstelle) in passende Felder bzw. additionalFields übernehmen.',
        '',
        'Strenge Regeln:',
        '1. Gib AUSSCHLIESSLICH ein gültiges JSON-Objekt ohne Markdown-Fences oder Zusatztext zurück.',
        '2. Erfinde NIEMALS Daten. Nicht erkennbare oder fehlende Felder müssen exakt null sein.',
        '3. Datumsangaben immer im Format DD.MM.YYYY (falls vollständig lesbar).',
        '4. Straße und Hausnummer getrennt in "street" und "houseNr" ausgeben.',
        '5. Bei unscharfen, abgeschnittenen, unlesbaren oder abgelaufenen Dokumenten konkrete Hinweise in "warnings" aufnehmen.',
        '6. Weitere nützliche erkannte Felder (z. B. Betriebsbeginn, Augenfarbe, Größe, Zählernummer, MaLo-ID, Jahresverbrauch, Spitzenlast, Kundennummer) in "additionalFields" als Key-Value-Strings speichern.',
        '',
        'Erwartetes JSON-Schema:',
        '{',
        '  "detectedDocType": "Gewerbeschein | Handelsregisterauszug | Personalausweis (Vorderseite) | Personalausweis (Rückseite) | Reisepass | Lastgang | Steuerdokument | Bankdokument | Sonstiges",',
        '  "firstName": string | null,',
        '  "lastName": string | null,',
        '  "fullName": string | null,',
        '  "birthDate": string | null,',
        '  "birthPlace": string | null,',
        '  "nationality": string | null,',
        '  "idDocumentNumber": string | null,',
        '  "idValidUntil": string | null,',
        '  "issuingAuthority": string | null,',
        '  "companyName": string | null,',
        '  "legalForm": string | null,',
        '  "businessActivity": string | null,',
        '  "registrationNumber": string | null,',
        '  "registrationDate": string | null,',
        '  "street": string | null,',
        '  "houseNr": string | null,',
        '  "plz": string | null,',
        '  "city": string | null,',
        '  "country": string | null,',
        '  "taxId": string | null,',
        '  "vatId": string | null,',
        '  "taxOffice": string | null,',
        '  "iban": string | null,',
        '  "bic": string | null,',
        '  "bankName": string | null,',
        '  "email": string | null,',
        '  "phone": string | null,',
        '  "summary": string,',
        '  "additionalFields": { "Feldname": "Wert" },',
        '  "warnings": [ "Hinweis" ]',
        '}'
    ]
        .filter(Boolean)
        .join('\n');
}

async function callGeminiWithCascade(contentParts) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        throw new Error('GEMINI_API_KEY ist nicht konfiguriert.');
    }

    const genAI = new GoogleGenerativeAI(apiKey);
    const errors = [];

    for (const modelName of GEMINI_MODELS) {
        try {
            const model = genAI.getGenerativeModel({
                model: modelName,
                generationConfig: {
                    temperature: 0.1,
                    responseMimeType: 'application/json'
                }
            });
            const result = await model.generateContent(contentParts);
            const responseText = result?.response?.text?.() || '';
            const parsed = extractJsonObject(responseText);
            if (!parsed) {
                throw new Error(`Ungültige JSON-Antwort von ${modelName}`);
            }
            return { parsed, aiModel: modelName };
        } catch (err) {
            const msg = err?.message || String(err);
            console.warn(`[DocumentExtraction] Model ${modelName} failed:`, msg);
            errors.push(`${modelName}: ${msg}`);
        }
    }

    throw new Error(`Alle KI-Modelle fehlgeschlagen (${errors.join(' | ')})`);
}

async function extractDocumentDataFromFile(filePath, options = {}) {
    const {
        mimeType: providedMimeType,
        documentTypeHint = 'SONSTIGES',
        originalFileName = path.basename(filePath || '')
    } = options;

    if (!filePath || !fs.existsSync(filePath)) {
        return {
            success: false,
            aiModel: null,
            fields: {},
            extractedJson: null,
            errorMessage: 'Datei nicht auf dem Server vorhanden.'
        };
    }

    const stat = fs.statSync(filePath);
    if (stat.size > MAX_FILE_SIZE_BYTES) {
        return {
            success: false,
            aiModel: null,
            fields: {},
            extractedJson: null,
            errorMessage: `Datei ist zu groß (${Math.round(stat.size / (1024 * 1024))} MB). Maximal erlaubt sind 15 MB.`
        };
    }

    const mimeType = inferMimeType(filePath, providedMimeType);
    const textMode = isTextFile(filePath, mimeType);
    const multimodalMode = isMultimodalFile(mimeType);

    if (!textMode && !multimodalMode) {
        return {
            success: false,
            aiModel: null,
            fields: {},
            extractedJson: null,
            errorMessage: `Dateiformat "${mimeType || path.extname(filePath)}" wird für die automatische Extraktion aktuell nicht unterstützt. Unterstützte Formate: PDF, JPG, PNG, WEBP, GIF, HEIC, CSV, TXT.`
        };
    }

    const prompt = buildExtractionPrompt(documentTypeHint, originalFileName);

    if (textMode) {
        const rawText = fs.readFileSync(filePath, 'utf8');
        const clippedText = rawText.slice(0, MAX_TEXT_CHARS);

        if (process.env.GEMINI_API_KEY) {
            try {
                const { parsed, aiModel } = await callGeminiWithCascade([
                    { text: `${prompt}\n\n--- DATEIINHALT (gekürzt auf max. ${MAX_TEXT_CHARS} Zeichen) ---\n${clippedText}` }
                ]);
                const normalized = normalizeExtractedPayload(parsed, documentTypeHint);
                return {
                    success: true,
                    aiModel,
                    fields: normalized.fields,
                    extractedJson: normalized.extractedJson,
                    errorMessage: null
                };
            } catch (err) {
                console.warn('[DocumentExtraction] Gemini text extraction failed, using regex fallback:', err.message);
            }
        }

        const fallback = extractTextFallback(clippedText, documentTypeHint, originalFileName);
        return {
            success: true,
            aiModel: 'regex-fallback',
            fields: fallback.fields,
            extractedJson: fallback.extractedJson,
            errorMessage: null
        };
    }

    // Multimodal (PDF / Image)
    if (!process.env.GEMINI_API_KEY) {
        return {
            success: false,
            aiModel: null,
            fields: {},
            extractedJson: null,
            errorMessage: 'GEMINI_API_KEY fehlt auf dem Server – PDF-/Bild-Extraktion nicht möglich.'
        };
    }

    try {
        const buffer = fs.readFileSync(filePath);
        const base64Data = buffer.toString('base64');
        const { parsed, aiModel } = await callGeminiWithCascade([
            { text: prompt },
            {
                inlineData: {
                    mimeType,
                    data: base64Data
                }
            }
        ]);
        const normalized = normalizeExtractedPayload(parsed, documentTypeHint);
        return {
            success: true,
            aiModel,
            fields: normalized.fields,
            extractedJson: normalized.extractedJson,
            errorMessage: null
        };
    } catch (err) {
        return {
            success: false,
            aiModel: null,
            fields: {},
            extractedJson: null,
            errorMessage: err?.message || 'Unbekannter Fehler bei der KI-Extraktion.'
        };
    }
}

async function processDocumentExtractionById(prisma, extractionId, explicitFilePath = null) {
    const id = parseInt(extractionId, 10);
    if (isNaN(id) || id <= 0) {
        throw new Error('Ungültige Extraktions-ID.');
    }

    const record = await prisma.documentExtraction.findUnique({ where: { id } });
    if (!record) {
        throw new Error('Dokument-Eintrag nicht gefunden.');
    }

    if (record.status !== 'PROCESSING') {
        await prisma.documentExtraction.update({
            where: { id },
            data: { status: 'PROCESSING', errorMessage: null }
        });
    }

    const filePath = explicitFilePath || resolveSafeUploadPath(record.fileUrl);
    if (!filePath || !fs.existsSync(filePath)) {
        return prisma.documentExtraction.update({
            where: { id },
            data: {
                status: 'FAILED',
                errorMessage: 'Datei nicht mehr auf dem Server vorhanden.'
            },
            include: { partnerApplication: true }
        });
    }

    try {
        const result = await extractDocumentDataFromFile(filePath, {
            mimeType: record.mimeType,
            documentTypeHint: record.documentType,
            originalFileName: record.fileName
        });

        if (!result.success) {
            return prisma.documentExtraction.update({
                where: { id },
                data: {
                    status: 'FAILED',
                    errorMessage: result.errorMessage || 'Extraktion fehlgeschlagen.'
                },
                include: { partnerApplication: true }
            });
        }

        const f = result.fields;
        return prisma.documentExtraction.update({
            where: { id },
            data: {
                status: 'COMPLETED',
                errorMessage: null,
                aiModel: result.aiModel,
                detectedDocType: f.detectedDocType || null,
                firstName: f.firstName || null,
                lastName: f.lastName || null,
                fullName: f.fullName || null,
                birthDate: f.birthDate || null,
                birthPlace: f.birthPlace || null,
                nationality: f.nationality || null,
                idDocumentNumber: f.idDocumentNumber || null,
                idValidUntil: f.idValidUntil || null,
                issuingAuthority: f.issuingAuthority || null,
                companyName: f.companyName || null,
                legalForm: f.legalForm || null,
                businessActivity: f.businessActivity || null,
                registrationNumber: f.registrationNumber || null,
                registrationDate: f.registrationDate || null,
                street: f.street || null,
                houseNr: f.houseNr || null,
                plz: f.plz || null,
                city: f.city || null,
                country: f.country || null,
                taxId: f.taxId || null,
                vatId: f.vatId || null,
                taxOffice: f.taxOffice || null,
                iban: f.iban || null,
                bic: f.bic || null,
                bankName: f.bankName || null,
                email: f.email || null,
                phone: f.phone || null,
                summary: f.summary || null,
                extractedJson: result.extractedJson || null
            },
            include: { partnerApplication: true }
        });
    } catch (err) {
        console.error(`[DocumentExtraction] Error processing #${id}:`, err);
        return prisma.documentExtraction.update({
            where: { id },
            data: {
                status: 'FAILED',
                errorMessage: err?.message || 'Unerwarteter Fehler bei der Verarbeitung.'
            },
            include: { partnerApplication: true }
        });
    }
}

async function createAndExtractDocument({
    prisma,
    file,
    source = 'STAMMDATEN',
    documentType = 'SONSTIGES',
    partnerApplicationId = null,
    uploaderName = null,
    uploaderEmail = null,
    runInBackground = false
}) {
    if (!file) {
        throw new Error('Keine Datei übergeben.');
    }

    const storedFileName = file.filename || (file.path ? path.basename(file.path) : null);
    const fileUrl = storedFileName ? `/uploads/${storedFileName}` : null;
    const originalName = file.originalname || storedFileName || 'Dokument';
    const mimeType = inferMimeType(file.path || originalName, file.mimetype);
    const parsedAppId = partnerApplicationId ? parseInt(partnerApplicationId, 10) : null;

    const record = await prisma.documentExtraction.create({
        data: {
            source: normalizeSource(source),
            documentType: normalizeDocumentType(documentType),
            partnerApplicationId: parsedAppId && !isNaN(parsedAppId) ? parsedAppId : null,
            uploaderName: normalizeStringField(uploaderName),
            uploaderEmail: normalizeStringField(uploaderEmail),
            fileName: originalName,
            storedFileName,
            fileUrl,
            mimeType,
            fileSize: typeof file.size === 'number' ? file.size : null,
            status: 'PROCESSING'
        },
        include: { partnerApplication: true }
    });

    if (runInBackground) {
        setImmediate(() => {
            processDocumentExtractionById(prisma, record.id, file.path).catch((err) => {
                console.error(`[DocumentExtraction] Background task failed for #${record.id}:`, err);
            });
        });
        return record;
    }

    return processDocumentExtractionById(prisma, record.id, file.path);
}

async function backfillExistingPartnerDocuments(prisma) {
    const apps = await prisma.partnerApplication.findMany({
        where: {
            OR: [
                { tradeLicenseUrl: { not: null } },
                { idCardFrontUrl: { not: null } },
                { idCardBackUrl: { not: null } }
            ]
        },
        orderBy: { createdAt: 'desc' }
    });

    const existingRows = await prisma.documentExtraction.findMany({
        select: { fileUrl: true }
    });
    const existingUrls = new Set(existingRows.map((r) => r.fileUrl).filter(Boolean));

    let createdCount = 0;
    let completedCount = 0;
    let failedCount = 0;
    let skippedCount = 0;

    for (const app of apps) {
        const docs = [
            { url: app.tradeLicenseUrl, type: 'GEWERBESCHEIN' },
            { url: app.idCardFrontUrl, type: 'AUSWEIS_VORNE' },
            { url: app.idCardBackUrl, type: 'AUSWEIS_HINTEN' }
        ].filter((d) => d.url && String(d.url).trim().length > 0);

        for (const doc of docs) {
            if (existingUrls.has(doc.url)) {
                skippedCount++;
                continue;
            }
            existingUrls.add(doc.url);

            const resolvedPath = resolveSafeUploadPath(doc.url);
            const storedFileName = doc.url.startsWith('/uploads/') ? doc.url.slice('/uploads/'.length) : path.basename(doc.url);
            const existsOnDisk = Boolean(resolvedPath && fs.existsSync(resolvedPath));
            const mimeType = inferMimeType(storedFileName, '');
            const fileSize = existsOnDisk ? fs.statSync(resolvedPath).size : null;

            const record = await prisma.documentExtraction.create({
                data: {
                    source: 'STAMMDATEN',
                    documentType: doc.type,
                    partnerApplicationId: app.id,
                    uploaderName: app.fullName || null,
                    uploaderEmail: app.email || null,
                    fileName: storedFileName,
                    storedFileName,
                    fileUrl: doc.url,
                    mimeType,
                    fileSize,
                    status: existsOnDisk ? 'PROCESSING' : 'FAILED',
                    errorMessage: existsOnDisk ? null : 'Datei nicht mehr auf dem Server vorhanden.'
                }
            });
            createdCount++;

            if (!existsOnDisk) {
                failedCount++;
                continue;
            }

            const processed = await processDocumentExtractionById(prisma, record.id, resolvedPath);
            if (processed.status === 'COMPLETED') completedCount++;
            else failedCount++;
        }
    }

    return {
        scannedApplications: apps.length,
        createdCount,
        completedCount,
        failedCount,
        skippedCount
    };
}

async function applyExtractionToPartnerApplication(prisma, extractionId, options = {}) {
    const { overwriteExisting = false } = options;
    const id = parseInt(extractionId, 10);
    if (isNaN(id) || id <= 0) {
        throw new Error('Ungültige Extraktions-ID.');
    }

    const extraction = await prisma.documentExtraction.findUnique({
        where: { id },
        include: { partnerApplication: true }
    });
    if (!extraction) {
        throw new Error('Dokument-Extraktion nicht gefunden.');
    }
    if (!extraction.partnerApplicationId || !extraction.partnerApplication) {
        throw new Error('Dieses Dokument ist mit keiner Partner-Bewerbung verknüpft.');
    }

    const partner = extraction.partnerApplication;
    const fieldMap = [
        ['firstName', extraction.firstName],
        ['lastName', extraction.lastName],
        ['fullName', extraction.fullName],
        ['birthDate', extraction.birthDate],
        ['street', extraction.street],
        ['houseNr', extraction.houseNr],
        ['plz', extraction.plz],
        ['city', extraction.city],
        ['country', extraction.country],
        ['companyName', extraction.companyName],
        ['legalForm', extraction.legalForm],
        ['taxId', extraction.taxId || extraction.vatId],
        ['taxOffice', extraction.taxOffice],
        ['iban', extraction.iban],
        ['bic', extraction.bic],
        ['bankName', extraction.bankName],
        ['email', extraction.email],
        ['phone', extraction.phone]
    ];

    const updateData = {};
    const appliedFields = [];

    for (const [key, extractedValue] of fieldMap) {
        const cleanVal = normalizeStringField(extractedValue);
        if (!cleanVal) continue;
        const currentVal = normalizeStringField(partner[key]);
        if (overwriteExisting || !currentVal) {
            updateData[key] = cleanVal;
            appliedFields.push(key);
        }
    }

    // Keep fullName consistent if firstName or lastName were applied without fullName
    if ((updateData.firstName || updateData.lastName) && !updateData.fullName) {
        const combined = `${updateData.firstName || partner.firstName || ''} ${updateData.lastName || partner.lastName || ''}`.trim();
        if (combined && (overwriteExisting || !normalizeStringField(partner.fullName))) {
            updateData.fullName = combined;
            if (!appliedFields.includes('fullName')) appliedFields.push('fullName');
        }
    }

    if (Object.keys(updateData).length === 0) {
        return {
            partner,
            appliedFields: []
        };
    }

    const updatedPartner = await prisma.partnerApplication.update({
        where: { id: partner.id },
        data: updateData
    });

    return {
        partner: updatedPartner,
        appliedFields
    };
}

module.exports = {
    MAX_FILE_SIZE_BYTES,
    GEMINI_MODELS,
    UPLOADS_DIR,
    resolveSafeUploadPath,
    inferMimeType,
    extractJsonObject,
    normalizeStringField,
    normalizeIban,
    normalizeGermanDate,
    normalizeExtractedPayload,
    extractTextFallback,
    extractDocumentDataFromFile,
    processDocumentExtractionById,
    createAndExtractDocument,
    backfillExistingPartnerDocuments,
    applyExtractionToPartnerApplication
};
