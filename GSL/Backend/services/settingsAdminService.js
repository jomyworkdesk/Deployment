const bcrypt = require("bcryptjs");
const repository = require("../repositories/settingsAdminRepository");

const cleanText = (value) => String(value ?? "").trim();
const nullableText = (value) => cleanText(value) || null;

const requiredText = (value, label) => {
    const text = cleanText(value);
    if (!text) throw new Error(`${label} is required`);
    return text;
};

const toInteger = (value, label) => {
    const number = Number(value);
    if (!Number.isInteger(number)) throw new Error(`${label} is invalid`);
    return number;
};

const nullableNumber = (value) => {
    if (value === undefined || value === null || value === "") return null;
    const number = Number(value);
    if (!Number.isFinite(number)) throw new Error("Number value is invalid");
    return number;
};

const nullableDocumentInteger = (value, label) => {
    if (value == null || (typeof value === "string" && !value.trim())) return null;
    if (typeof value !== "number" && typeof value !== "string") throw new Error(`${label} is invalid`);

    const number = toInteger(value, label);
    if (number < -2147483648 || number > 2147483647) throw new Error(`${label} is out of range`);
    return number;
};

const documentText = (value, label) => {
    if (value != null && typeof value !== "string") throw new Error(`${label} is invalid`);

    const text = nullableText(value);
    if (text?.length > 50) throw new Error(`${label} must be 50 characters or fewer`);
    return text;
};

const lastDocumentFields = {
    DocumentName: (value) => documentText(value, "Document name"),
    DocumentType: (value) => nullableDocumentInteger(value, "Document type"),
    DocumentNumber: (value) => documentText(value, "Document number"),
    DocumentDate: (value) => documentText(value, "Document date"),
    Status: (value) => nullableDocumentInteger(value, "Status"),
    UserID: (value) => nullableDocumentInteger(value, "User ID")
};

const validateLastDocument = async (payload, partial = false) => {
    const document = Object.fromEntries(Object.entries(lastDocumentFields)
        .filter(([field]) => !partial || Object.hasOwn(payload, field))
        .map(([field, normalize]) => [field, normalize(payload[field])])
    );

    if (!partial) document.Status ??= 1;
    if (Object.hasOwn(document, "Status") && ![1, 2, 3].includes(document.Status)) {
        throw new Error("Status must be Inactive, Multi user, or Single user");
    }

    if (document.UserID != null) {
        const users = await repository.listLastDocumentUsers();
        if (!users.some((user) => String(user.ID) === String(document.UserID))) {
            throw new Error("Select an eligible account user");
        }
    }

    return document;
};

const updateLastDocument = async (_databaseName, key, payload) => {
    const id = nullableDocumentInteger(key, "Document ID");
    if (id === null) throw new Error("Document ID is required");

    return repository.updateLastDocument(id, await validateLastDocument(payload, true));
};

const toBoolean = (value, defaultValue = false) => {
    if (value === undefined || value === null || value === "") return defaultValue;
    if (typeof value === "boolean") return value;
    if (value === 1 || value === "1") return true;
    if (value === 0 || value === "0") return false;
    return String(value).toLowerCase() === "true";
};

const getDatabaseName = (context = {}) => {
    if (!context.DatabaseName) throw new Error("Database name is required");
    return context.DatabaseName;
};

const parseRolePageKey = (key) => {
    const [roleId, pageId] = String(key || "").split(":");
    return {
        roleId: toInteger(roleId, "Role id"),
        pageId: toInteger(pageId, "Page id")
    };
};

const normalizePassword = async (value, currentPassword, required) => {
    const password = cleanText(value);
    if (!password) {
        if (required) throw new Error("Password is required");
        return currentPassword;
    }

    if (password.startsWith("$2a$") || password.startsWith("$2b$") || password.startsWith("$2y$")) {
        return password;
    }

    return bcrypt.hash(password, 10);
};

const resources = {
    "last-documents": {
        list: repository.listLastDocuments,
        create: async (_databaseName, payload) => repository.createLastDocument(await validateLastDocument(payload)),
        update: updateLastDocument
    },
    "last-document-users": {
        list: repository.listLastDocumentUsers
    },
    pages: {
        list: repository.listPages,
        get: (databaseName, key) => repository.getPage(databaseName, toInteger(key, "Page id")),
        create: (databaseName, payload) => repository.createPage({
            databaseName,
            PageName: requiredText(payload.PageName, "Page name"),
            MenuText: nullableText(payload.MenuText),
            Route: requiredText(payload.Route, "Route"),
            SortOrder: nullableNumber(payload.SortOrder),
            IsActive: toBoolean(payload.IsActive, true)
        }),
        update: (databaseName, key, payload) => repository.updatePage(databaseName, toInteger(key, "Page id"), {
            PageName: requiredText(payload.PageName, "Page name"),
            MenuText: nullableText(payload.MenuText),
            Route: requiredText(payload.Route, "Route"),
            SortOrder: nullableNumber(payload.SortOrder),
            IsActive: toBoolean(payload.IsActive, true)
        })
    },
    "role-page-access": {
        list: repository.listRolePageAccess,
        get: (databaseName, key) => {
            const { roleId, pageId } = parseRolePageKey(key);
            return repository.getRolePageAccess(databaseName, roleId, pageId);
        },
        create: (databaseName, payload) => repository.createRolePageAccess({
            databaseName,
            RoleId: toInteger(payload.RoleId, "Role id"),
            PageId: toInteger(payload.PageId, "Page id"),
            HasAccess: toBoolean(payload.HasAccess, true)
        }),
        update: (databaseName, key, payload) => {
            const { roleId, pageId } = parseRolePageKey(key);
            return repository.updateRolePageAccess(databaseName, roleId, pageId, {
                HasAccess: toBoolean(payload.HasAccess, false)
            });
        }
    },
    roles: {
        list: repository.listUserRoles,
        get: (databaseName, key) => repository.getUserRole(databaseName, toInteger(key, "Role id")),
        create: (databaseName, payload) => repository.createUserRole({
            databaseName,
            RoleName: requiredText(payload.RoleName, "Role name"),
            Description: nullableText(payload.Description),
            IsActive: toBoolean(payload.IsActive, true)
        }),
        update: (databaseName, key, payload) => repository.updateUserRole(databaseName, toInteger(key, "Role id"), {
            RoleName: requiredText(payload.RoleName, "Role name"),
            Description: nullableText(payload.Description),
            IsActive: toBoolean(payload.IsActive, true)
        })
    },
    "web-logins": {
        list: repository.listWebLogins,
        get: (databaseName, key) => repository.getWebLogin(databaseName, toInteger(key, "Auto index")),
        create: async (databaseName, payload) => repository.createWebLogin({
            databaseName,
            UserName: requiredText(payload.UserName, "User name"),
            Password: await normalizePassword(payload.Password, null, true),
            RoleId: nullableNumber(payload.RoleId),
            IsActive: toBoolean(payload.IsActive, true)
        }),
        update: async (databaseName, key, payload) => {
            const autoIndex = toInteger(key, "Auto index");
            const existing = await repository.getWebLogin(databaseName, autoIndex);
            if (!existing) return null;

            return repository.updateWebLogin(databaseName, autoIndex, {
                UserName: requiredText(payload.UserName, "User name"),
                Password: await normalizePassword(payload.Password, existing.Password, false),
                RoleId: nullableNumber(payload.RoleId),
                IsActive: toBoolean(payload.IsActive, true)
            });
        }
    }
};

const getResourceAction = (resourceName, action) => {
    const resource = Object.hasOwn(resources, resourceName) ? resources[resourceName] : null;
    if (!resource) throw new Error("Unknown settings resource");
    if (!resource[action]) throw new Error("This operation is not supported for this settings resource");
    return resource[action];
};

const list = (resourceName, context) =>
    getResourceAction(resourceName, "list")(getDatabaseName(context));

const get = (resourceName, key, context) =>
    getResourceAction(resourceName, "get")(getDatabaseName(context), key);

const create = (resourceName, payload, context) =>
    getResourceAction(resourceName, "create")(getDatabaseName(context), payload);

const update = (resourceName, key, payload, context) =>
    getResourceAction(resourceName, "update")(getDatabaseName(context), key, payload);

module.exports = {
    list,
    get,
    create,
    update
};
