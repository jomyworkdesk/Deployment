const db = require("../db");
const dbSecondary = require("../dbSecondary");

const HISTORY_BATCH_SIZE = Number(process.env.HISTORY_HEADER_QUEUE_BATCH_SIZE) || 500;

const normalizeText = (value) => {
    if (value === null || value === undefined) return null;

    const text = String(value).trim();
    return text === "" ? null : text;
};

const normalizeNumber = (value) => {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
};

const normalizeDateText = (value) => {
    if (!value) return null;
    if (value instanceof Date) return value.toISOString().slice(0, 10);

    const text = String(value).trim();
    const isoMatch = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (isoMatch) {
        const [, year, month, day] = isoMatch;
        return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
    }

    const slashMatch = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (slashMatch) {
        const [, month, day, year] = slashMatch;
        return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
    }

    return text;
};

const escapeSql = (value) => String(value).replace(/'/g, "''");

const historyDocumentNumberSql = "LTRIM(RTRIM(DocumentNumber))";

const buildDocumentTypeFilter = (documentType) => {
    const numericDocumentType = normalizeNumber(documentType);
    return numericDocumentType === null
        ? `DocumentType = '${escapeSql(documentType)}'`
        : `DocumentType = ${numericDocumentType}`;
};

const buildDocumentNumberFilter = (lastDocumentNumber) => {
    const documentNumber = normalizeText(lastDocumentNumber);
    if (!documentNumber) {
        return "";
    }

    return `AND ${historyDocumentNumberSql} > '${escapeSql(documentNumber)}'`;
};

const buildDocumentDateFilter = (lastDocumentDate) => {
    const documentDate = normalizeDateText(lastDocumentDate);
    if (!documentDate) {
        return "";
    }

    return `AND DocumentDate >= CONVERT('${escapeSql(documentDate)}', SQL_DATE)`;
};

const getLastDocuments = async () => {
    return dbSecondary.query`
        SELECT DocumentType, DocumentNumber, DocumentDate, Status, UserID
        FROM E_lastDocument
        WHERE Status IN (2, 3)
    `;
};

const getNewHistoryDocuments = async (lastDocument) => {
    const documentType = normalizeText(lastDocument?.DocumentType);
    if (!documentType) {
        console.warn("[HistoryHeaderQueue] Skipping E_lastDocument row without DocumentType", lastDocument);
        return [];
    }

    const checkpointStatus = Number(lastDocument.Status);
    const userIdText = normalizeText(lastDocument.UserID);
    const checkpointUserId = checkpointStatus === 3 && userIdText !== null ? Number(userIdText) : null;
    if (checkpointStatus === 3 && !Number.isSafeInteger(checkpointUserId)) {
        console.warn("[HistoryHeaderQueue] Skipping single-user E_lastDocument row without a valid UserID", lastDocument);
        return [];
    }
    const userFilter = checkpointStatus === 3 ? `AND UserID = ${checkpointUserId}` : "";

    const documents = await db.queryUnsafe(`
        SELECT TOP ${HISTORY_BATCH_SIZE}
            DocumentType,
            ${historyDocumentNumberSql} AS DocumentNumber,
            DocumentDate
        FROM HistoryHeader
        WHERE ${buildDocumentTypeFilter(documentType)}
        ${buildDocumentNumberFilter(lastDocument.DocumentNumber)}
        ${buildDocumentDateFilter(lastDocument.DocumentDate)}
        ${userFilter}
        ORDER BY ${historyDocumentNumberSql} ASC
    `);

    console.log(`[HistoryHeaderQueue] ${JSON.stringify({
        sourceDsn: process.env.PRIMARY_DB_DSN,
        checkpointDsn: process.env.SECONDARY_DB_DSN,
        documentType,
        lastDocumentNumber: normalizeText(lastDocument.DocumentNumber),
        lastDocumentDate: normalizeDateText(lastDocument.DocumentDate),
        found: documents.length
    })}`);

    return documents.map((document) => ({ ...document, checkpointStatus, checkpointUserId }));
};

const insertQueueDocument = async (client, document) => {
    const docType = normalizeNumber(document.DocumentType);
    const documentNumber = normalizeText(document.DocumentNumber);
    const invDate = normalizeDateText(document.DocumentDate);

    if (docType === null || !documentNumber) return 0;

    try {
        const existingRows = await client.query`
            SELECT TOP 1 QueueID
            FROM E_InvoiceQueue
            WHERE AutoIndex = ${documentNumber}
        `;

        if (existingRows.length > 0) return 0;

        const nextQueueRows = await client.query`
            SELECT MAX(QueueID) AS MaxQueueID
            FROM E_InvoiceQueue
        `;
        const nextQueueId = normalizeNumber(nextQueueRows[0]?.MaxQueueID) + 1 || 1;

        return await client.execute`
            INSERT INTO E_InvoiceQueue (
                QueueID,
                AutoIndex,
                DocType,
                InvNumber,
                instanceIdentifier,
                InvDate,
                autosend,
                IsInvoiced,
                IsSent,
                IsReceived,
                IsError,
                InvoicedAt,
                SentAt,
                ReceivedAt,
                ErrorAt,
                RetryCount,
                ErrorMessage,
                CreatedAt,
                IsProcessing,
                Status
            )
            VALUES (
                ${nextQueueId},
                ${documentNumber},
                ${docType},
                ${documentNumber},
                NULL,
                ${invDate},
                1,
                0,
                0,
                0,
                0,
                NULL,
                NULL,
                NULL,
                NULL,
                0,
                NULL,
                now(),
                0,
                1
            )
        `;
    } catch (error) {
        error.message = `insert E_InvoiceQueue failed for DocType=${docType}, DocumentNumber=${documentNumber}, DocumentDate=${invDate}: ${error.message}`;
        throw error;
    }
};

const updateLastDocument = async (client, document) => {
    const docType = normalizeNumber(document.DocumentType);
    if (docType === null) return 0;

    const { checkpointStatus, checkpointUserId } = document;
    const userFilter = checkpointStatus === 3 ? "AND UserID = @p4" : "";

    try {
        return await client.executeStatement(`
            UPDATE E_lastDocument
            SET DocumentNumber = @p0,
                DocumentDate = @p1,
                UpdatedAt = now()
            WHERE DocumentType = @p2
              AND Status = @p3
              ${userFilter}
        `, [
            normalizeText(document.DocumentNumber),
            normalizeDateText(document.DocumentDate),
            docType,
            checkpointStatus,
            checkpointUserId
        ]);
    } catch (error) {
        error.message = `update E_lastDocument failed for DocType=${docType}, DocumentNumber=${normalizeText(document.DocumentNumber)}, DocumentDate=${normalizeDateText(document.DocumentDate)}: ${error.message}`;
        throw error;
    }
};

const queueHistoryDocuments = async (documents = []) => {
    if (!documents.length) {
        return {
            inserted: 0,
            updatedLastDocuments: 0
        };
    }

    let inserted = 0;
    let updatedLastDocuments = 0;
    const latestByCheckpoint = new Map();

    for (const document of documents) {
        inserted += await insertQueueDocument(dbSecondary, document);
        const checkpointKey = JSON.stringify([
            String(document.DocumentType),
            document.checkpointStatus,
            document.checkpointUserId
        ]);
        latestByCheckpoint.set(checkpointKey, document);
    }

    for (const document of latestByCheckpoint.values()) {
        updatedLastDocuments += await updateLastDocument(dbSecondary, document);
    }

    return {
        inserted,
        updatedLastDocuments
    };
};

module.exports = {
    getLastDocuments,
    getNewHistoryDocuments,
    queueHistoryDocuments
};
