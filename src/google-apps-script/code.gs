const USERS_SHEET_NAME = "Users";
const CLIENTS_SHEET_NAME = "Clients";
const AGENTS_SHEET_NAME = "Agents";
const WAFACASH_SHEET_NAME = "Wafacash";
const WE_PAY_PRO_SHEET_NAME = "We Pay Pro";

// Google Drive folder ID
const DRIVE_FOLDER_ID = "1g9wXnrBn63Vy0I6mjXX4Mta7KAD4iC3g";

const MAX_FILE_SIZE_MB = 10;
const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;

const ALLOWED_OPERATORS = ["INWI", "ORANGE", "IAM"];

// Google Drive backup folder ID for daily JSON audit logs
const BACKUP_FOLDER_ID = "1UzVVX4cK6I49CM-WAgtbfaFOAxFCw7hR";

// ============================================================================
// IMPORTANT — REPLACE BEFORE DEPLOYING:
// "PUT_SPREADSHEET_ID_HERE" is a placeholder. You MUST replace it with the
// real Google Sheet ID (the long id in the sheet's URL between /d/ and /edit)
// before copying this file into the Apps Script editor and deploying. Using
// an explicit ID instead of SpreadsheetApp.getActiveSpreadsheet() guarantees
// every execution writes to the same spreadsheet regardless of which
// deployment/copy of this script project handled the request — deploying
// with the placeholder still in place will make every request fail.
// ============================================================================
const SPREADSHEET_ID = "14EXZhPbeJCIb-lXhUu69hkqJ2HyUkoksDPZ5BELOABk";

function getSpreadsheet() {
  return SpreadsheetApp.openById(SPREADSHEET_ID);
}

// Backup/Audit Log Helpers
function getBackupFolder() {
  return DriveApp.getFolderById(BACKUP_FOLDER_ID);
}

function getTodayKey() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
}

function getMonthKey() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM");
}

function getOrCreateChildFolder(parentFolder, folderName) {
  const folders = parentFolder.getFoldersByName(folderName);
  if (folders.hasNext()) return folders.next();
  return parentFolder.createFolder(folderName);
}

function appendJsonBackup(kind, record) {
  // kind: "agents", "clients", "users", "wafacash" (previously "caches")
  // Stored at: <BACKUP_FOLDER_ID>/<yyyy-MM>/<kind>/<kind>-<yyyy-MM-dd>.json
  try {
    var mainFolder = getBackupFolder();
    var monthFolder = getOrCreateChildFolder(mainFolder, getMonthKey());
    var kindFolder = getOrCreateChildFolder(monthFolder, kind);

    var today = getTodayKey();
    var fileName = kind + "-" + today + ".json";

    var files = kindFolder.getFilesByName(fileName);
    var file = null;
    var existingData = [];

    if (files.hasNext()) {
      file = files.next();
      try {
        var content = file.getBlob().getDataAsString();
        existingData = JSON.parse(content);
        if (!Array.isArray(existingData)) {
          existingData = [];
        }
      } catch (parseErr) {
        // JSON is corrupted, recover by creating a new file
        Logger.log("Backup JSON corrupted for " + fileName + ": " + parseErr.message);
        var recoveredFileName = kind + "-" + today + "-recovered-" + Date.now() + ".json";
        kindFolder.createFile(recoveredFileName, JSON.stringify([record]));
        return;
      }
    }

    existingData.push(record);
    var content = JSON.stringify(existingData, null, 2);

    if (file) {
      file.setContent(content);
    } else {
      kindFolder.createFile(fileName, content).setMimeType("application/json");
    }
  } catch (err) {
    Logger.log("Backup error for " + kind + ": " + err.message);
    // Do not throw — backup failures must not block main operations
  }
}

function doPost(e) {
  try {
    const body = parseBody(e);

    if (!body.action) {
      return jsonResponse({
        success: false,
        message: "Action is required",
      });
    }

    switch (body.action) {
      case "login":
        return handleLogin(body);

      case "createClient":
        return handleCreateClient(body);

      case "getClients":
        return handleGetClients(body);

      case "createAgent":
        return handleCreateAgent(body);

      case "getAgents":
        return handleGetAgents(body);

      case "createCache":
      case "createWafacash":
        return handleCreateWafacash(body);

      case "getWafacash":
        return handleGetWafacash(body);

      case "updateWafacash":
        return handleUpdateWafacash(body);

      case "createWePayPro":
        return handleCreateWePayPro(body);

      case "getWePayPro":
        return handleGetWePayPro(body);

      case "createUser":
        return handleCreateUser(body);

      case "getUsers":
        return handleGetUsers(body);

      case "updateUser":
        return handleUpdateUser(body);

      default:
        return jsonResponse({
          success: false,
          message: "Unknown action",
        });
    }
  } catch (error) {
    return jsonResponse({
      success: false,
      message: error.message || "Server error",
    });
  }
}

function parseBody(e) {
  if (!e || !e.postData || !e.postData.contents) {
    throw new Error("Missing request body");
  }

  return JSON.parse(e.postData.contents);
}

function handleLogin(body) {
  const username = String(body.username || "").trim();
  const password = String(body.password || "").trim();

  if (!username || !password) {
    return jsonResponse({
      success: false,
      message: "Username and password are required",
    });
  }

  const sheet = getSheet(USERS_SHEET_NAME);
  const values = sheet.getDataRange().getValues();

  if (values.length < 2) {
    return jsonResponse({
      success: false,
      message: "No users found",
    });
  }

  const headers = values[0];
  const rows = values.slice(1);

  const matchedUser = rows
    .map((row) => rowToObject(headers, row))
    .find((item) => {
      return (
        String(item.username || "").trim() === username &&
        String(item.password || "").trim() === password
      );
    });

  if (!matchedUser) {
    return jsonResponse({
      success: false,
      message: "Identifiants incorrects",
    });
  }

  // Only "blocked" is treated as blocked.
  // Missing, empty, or any other unknown status allows login (backward compat).
  if (String(matchedUser.status || "").trim().toLowerCase() === "blocked") {
    return jsonResponse({
      success: false,
      message: "Votre compte est bloqué. Veuillez contacter l'administrateur.",
    });
  }

  return jsonResponse({
    success: true,
    user: {
      user_id: matchedUser.user_id,
      username: matchedUser.username,
      name: matchedUser.name,
      role: String(matchedUser.role || "").trim().toLowerCase() === "admin" ? "admin" : "commercial",
    },
  });
}

function handleCreateClient(body) {
  var start = Date.now();
  const operationId = generateOperationId("CL");
  Logger.log("createClient start — operation_id=" + operationId);

  const requiredFields = [
    "userId",
    "userName",
    "nom",
    "prenom",
    "cin",
    "ville",
    "telephone",
    "operator",
    "latitude",
    "longitude",
    "localisationLink",
  ];

  requiredFields.forEach((field) => {
    if (!body[field]) {
      throw new Error(`${field} is required`);
    }
  });

  const userId = String(body.userId || "").trim();
  const normalizedTelephone = normalizeMoroccanPhone(body.telephone);

  if (!isValidMoroccanPhone(normalizedTelephone)) {
    throw new Error("Invalid Moroccan phone number");
  }

  const operator = String(body.operator || "").trim().toUpperCase();

  if (!ALLOWED_OPERATORS.includes(operator)) {
    throw new Error("Invalid operator");
  }

  const latitude = String(body.latitude || "").trim();
  const longitude = String(body.longitude || "").trim();
  const localisationLink = String(body.localisationLink || "").trim();

  if (!latitude || !longitude || !localisationLink) {
    throw new Error("Location is required");
  }

  if (!body.cinRecto || !body.cinVerso || !body.pieceJointe) {
    throw new Error("All files are required");
  }

  const rootFolder = DriveApp.getFolderById(DRIVE_FOLDER_ID);
  const clientsFolder = getOrCreateChildFolder(rootFolder, "Clients");
  const folder = getOrCreatePersonFolder(clientsFolder, body.nom, body.prenom);

  const clientId = generateClientId();

  Logger.log("before upload files: " + (Date.now() - start));

  const cinRectoLink = uploadBase64File(folder, body.cinRecto, clientId, buildFileLabel("cin_recto", body.nom, body.prenom)).url;
  Logger.log("after cinRecto upload: " + (Date.now() - start));
  const cinVersoLink = uploadBase64File(folder, body.cinVerso, clientId, buildFileLabel("cin_verso", body.nom, body.prenom)).url;
  Logger.log("after cinVerso upload: " + (Date.now() - start));
  const pieceJointeLink = uploadBase64File(folder, body.pieceJointe, clientId, buildFileLabel("piece_jointe", body.nom, body.prenom)).url;
  Logger.log("after pieceJointe upload: " + (Date.now() - start));

  const sheet = getSheet(CLIENTS_SHEET_NAME);

  var lastRow;
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    ensureColumnExists(sheet, "operation_id", "created_by_name");

    sheet.appendRow([
      new Date(),
      clientId,
      body.nom,
      body.prenom,
      body.cin,
      body.ville,
      "", // telephone will be written as text below to keep leading 0
      operator,
      latitude,
      longitude,
      localisationLink,
      cinRectoLink,
      cinVersoLink,
      pieceJointeLink,
      userId,
      body.userName,
      operationId,
    ]);

    lastRow = sheet.getLastRow();
    const telephoneColumnIndex = 7; // telephone column

    sheet
      .getRange(lastRow, telephoneColumnIndex)
      .setNumberFormat("@")
      .setValue("'" + normalizedTelephone);

    Logger.log("after sheet append: " + (Date.now() - start));
    logSheetWrite(operationId, sheet, lastRow, "client_id", clientId);
  } catch (sheetError) {
    appendJsonBackup("clients", {
      event: "createClient_failed",
      status: "sheet_failed",
      created_at: formatDate(new Date()),
      operation_id: operationId,
      error_message: String(sheetError.message || sheetError),
      user_id: userId,
      username: body.userName,
      nom: body.nom,
      prenom: body.prenom,
      cin: body.cin,
      ville: body.ville,
      telephone: normalizedTelephone,
      operator: operator,
      cin_recto_url: cinRectoLink,
      cin_verso_url: cinVersoLink,
      piece_jointe_url: pieceJointeLink,
      latitude: latitude,
      longitude: longitude,
      localisation_link: localisationLink
    });
    throw sheetError;
  } finally {
    lock.releaseLock();
  }

  appendJsonBackup("clients", {
    event: "createClient_success",
    status: "sheet_saved",
    created_at: formatDate(new Date()),
    row_number: lastRow,
    operation_id: operationId,
    user_id: userId,
    username: body.userName,
    nom: body.nom,
    prenom: body.prenom,
    cin: body.cin,
    ville: body.ville,
    telephone: normalizedTelephone,
    operator: operator,
    cin_recto_url: cinRectoLink,
    cin_verso_url: cinVersoLink,
    piece_jointe_url: pieceJointeLink,
    latitude: latitude,
    longitude: longitude,
    localisation_link: localisationLink
  });

  Logger.log("after backup: " + (Date.now() - start));
  Logger.log("createClient done: " + (Date.now() - start));

  return jsonResponse({
    success: true,
    message: "Client enregistré avec succès",
    client_id: clientId,
    operation_id: operationId,
  });
}

function handleGetClients(body) {
  const userId = String(body.userId || "").trim();

  if (!userId) {
    throw new Error("userId is required");
  }

  const sheet = getSheet(CLIENTS_SHEET_NAME);
  const values = sheet.getDataRange().getValues();

  if (values.length < 2) {
    return jsonResponse({
      success: true,
      clients: [],
    });
  }

  const headers = values[0];
  const rows = values.slice(1);

  const isAdmin = getUserRole(userId) === "admin";

  const clients = rows
    .map((row) => rowToObject(headers, row))
    .filter((client) => {
      if (isAdmin) return true;
      return String(client.created_by_user_id || "").trim() === userId;
    })
    .map((client) => ({
      timestamp: formatDate(client.timestamp),
      client_id: client.client_id || "",
      nom: client.nom || "",
      prenom: client.prenom || "",
      cin: client.cin || "",
      ville: client.ville || "",
      telephone: client.telephone || "",
      operator: client.operator || "",
      latitude: client.latitude || "",
      longitude: client.longitude || "",
      localisation_link: client.localisation_link || "",
      cin_recto_link: client.cin_recto_link || "",
      cin_verso_link: client.cin_verso_link || "",
      piece_jointe_link: client.piece_jointe_link || "",
      created_by_user_id: client.created_by_user_id || "",
      created_by_name: client.created_by_name || "",
      operation_id: client.operation_id || "",
    }));

  return jsonResponse({
    success: true,
    clients,
  });
}

function handleCreateAgent(body) {
  var start = Date.now();
  const operationId = generateOperationId("AG");
  Logger.log("createAgent start — operation_id=" + operationId);

  const requiredFields = [
    "userId",
    "userName",
    "nom",
    "prenom",
    "telephone",
    "email",
    "typeAgent",
    "latitude",
    "longitude",
    "localisationLink",
  ];

  requiredFields.forEach((field) => {
    if (!body[field]) {
      throw new Error(`${field} is required`);
    }
  });

  const userId = String(body.userId || "").trim();
  const normalizedTelephone = normalizeMoroccanPhone(body.telephone);

  if (!isValidMoroccanPhone(normalizedTelephone)) {
    throw new Error("Invalid Moroccan phone number");
  }

  const email = String(body.email || "").trim();
  if (!isValidEmail(email)) {
    throw new Error("Invalid email address");
  }

  const typeAgent = String(body.typeAgent || "").trim();

  if (!["agence", "détaillant"].includes(typeAgent)) {
    throw new Error("Invalid agent type");
  }

  const latitude = String(body.latitude || "").trim();
  const longitude = String(body.longitude || "").trim();
  const localisationLink = String(body.localisationLink || "").trim();

  if (!latitude || !longitude || !localisationLink) {
    throw new Error("Location is required");
  }

  if (!body.photoDocument || !body.cinRecto || !body.cinVerso || !body.photoLocal) {
    throw new Error("All files are required");
  }

  const rootFolder = DriveApp.getFolderById(DRIVE_FOLDER_ID);
  const agentsFolder = getOrCreateChildFolder(rootFolder, "Agents");
  const folder = getOrCreatePersonFolder(agentsFolder, body.nom, body.prenom);
  const agentId = generateAgentId();

  Logger.log("before upload files: " + (Date.now() - start));

  const photoDocument = uploadBase64File(folder, body.photoDocument, agentId, buildFileLabel("photo_document", body.nom, body.prenom));
  Logger.log("after photoDocument upload: " + (Date.now() - start));
  const cinRecto      = uploadBase64File(folder, body.cinRecto,       agentId, buildFileLabel("cin_recto", body.nom, body.prenom));
  Logger.log("after cinRecto upload: " + (Date.now() - start));
  const cinVerso      = uploadBase64File(folder, body.cinVerso,       agentId, buildFileLabel("cin_verso", body.nom, body.prenom));
  Logger.log("after cinVerso upload: " + (Date.now() - start));
  const photoLocal    = uploadBase64File(folder, body.photoLocal,     agentId, buildFileLabel("photo_local", body.nom, body.prenom));
  Logger.log("after photoLocal upload: " + (Date.now() - start));

  const sheet = getOrCreateAgentsSheet();

  var lastRow;
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    ensureColumnExists(sheet, "operation_id", "agent_pdf_url");

    sheet.appendRow([
      new Date(),
      body.nom,
      body.prenom,
      "", // telephone written as text below to preserve leading 0 (col 4)
      email, // col 5
      typeAgent,
      photoDocument.url,
      cinRecto.url,
      cinVerso.url,
      photoLocal.url,
      latitude,
      longitude,
      localisationLink,
      userId,
      body.userName,
      "", // agent_pdf_url — updated below after PDF generation (col 16)
      operationId,
    ]);

    lastRow = sheet.getLastRow();
    const telephoneColumnIndex = 4; // column D — same trick as createClient

    sheet
      .getRange(lastRow, telephoneColumnIndex)
      .setNumberFormat("@")
      .setValue("'" + normalizedTelephone);

    Logger.log("after sheet append: " + (Date.now() - start));
    logSheetWrite(operationId, sheet, lastRow, "agent_id", agentId);
  } catch (sheetError) {
    appendJsonBackup("agents", {
      event: "createAgent_failed",
      status: "sheet_failed",
      created_at: formatDate(new Date()),
      operation_id: operationId,
      error_message: String(sheetError.message || sheetError),
      user_id: userId,
      username: body.userName,
      nom: body.nom,
      prenom: body.prenom,
      telephone: normalizedTelephone,
      email: email,
      type_agent: typeAgent,
      document_photo_url: photoDocument.url,
      cin_recto_url: cinRecto.url,
      cin_verso_url: cinVerso.url,
      local_photo_url: photoLocal.url,
      latitude: latitude,
      longitude: longitude,
      localisation_link: localisationLink
    });
    throw sheetError;
  } finally {
    lock.releaseLock();
  }

  // Generate PDF after the row is saved — failure here does not lose the agent
  var agentPdfUrl = "";
  var agentPdfError = "";
  try {
    agentPdfUrl = generateAgentPdf(folder, {
      nom: body.nom,
      prenom: body.prenom,
      telephone: normalizedTelephone,
      email: email,
      typeAgent: typeAgent,
      localisationLink: localisationLink,
    }, {
      photoDocument: photoDocument.fileId,
      cinRecto: cinRecto.fileId,
      cinVerso: cinVerso.fileId,
      photoLocal: photoLocal.fileId,
    });
  } catch (pdfError) {
    agentPdfError = String(pdfError.message || pdfError);
    Logger.log("PDF generation failed: " + agentPdfError);
  }

  if (agentPdfUrl) {
    var pdfColIndex = getAgentPdfColumnIndex(sheet);
    sheet.getRange(lastRow, pdfColIndex).setValue(agentPdfUrl);
  }

  Logger.log("after pdf generation: " + (Date.now() - start));

  appendJsonBackup("agents", {
    event: "createAgent_success",
    status: "sheet_saved",
    created_at: formatDate(new Date()),
    row_number: lastRow,
    operation_id: operationId,
    user_id: userId,
    username: body.userName,
    nom: body.nom,
    prenom: body.prenom,
    telephone: normalizedTelephone,
    email: email,
    type_agent: typeAgent,
    document_photo_url: photoDocument.url,
    cin_recto_url: cinRecto.url,
    cin_verso_url: cinVerso.url,
    local_photo_url: photoLocal.url,
    latitude: latitude,
    longitude: longitude,
    localisation_link: localisationLink,
    agent_pdf_url: agentPdfUrl || "",
    pdf_error: agentPdfError || ""
  });

  Logger.log("after backup: " + (Date.now() - start));
  Logger.log("createAgent done: " + (Date.now() - start));

  return jsonResponse({
    success: true,
    message: "Agent enregistré avec succès",
    pdf_debug: agentPdfError || null,
    operation_id: operationId,
  });
}

function handleGetAgents(body) {
  const userId = String(body.userId || "").trim();

  if (!userId) {
    throw new Error("userId is required");
  }

  const spreadsheet = getSpreadsheet();
  const sheet = spreadsheet.getSheetByName(AGENTS_SHEET_NAME);

  if (!sheet) {
    return jsonResponse({ success: true, agents: [] });
  }

  const values = sheet.getDataRange().getValues();

  if (values.length < 2) {
    return jsonResponse({ success: true, agents: [] });
  }

  const headers = values[0];
  const rows = values.slice(1);

  const isAdmin = getUserRole(userId) === "admin";

  const agents = rows
    .map((row) => rowToObject(headers, row))
    .filter((agent) => {
      if (isAdmin) return true;
      return String(agent.created_by_user_id || "").trim() === userId;
    })
    .map((agent) => ({
      created_at: formatDate(agent.created_at),
      created_by_user_id: agent.created_by_user_id || "",
      created_by_username: agent.created_by_username || "",
      nom: agent.nom || "",
      prenom: agent.prenom || "",
      telephone: agent.telephone || "",
      email: agent.email || "",
      type_agent: agent.type_agent || "",
      document_photo_url: agent.document_photo_url || "",
      cin_recto_url: agent.cin_recto_url || "",
      cin_verso_url: agent.cin_verso_url || "",
      local_photo_url: agent.local_photo_url || "",
      latitude: agent.latitude || "",
      longitude: agent.longitude || "",
      localisation_link: agent.localisation_link || "",
      agent_pdf_url: agent.agent_pdf_url || "",
      operation_id: agent.operation_id || "",
    }));

  return jsonResponse({ success: true, agents });
}

function handleCreateWafacash(body) {
  var start = Date.now();
  const operationId = generateOperationId("WF");
  Logger.log("createWafacash start — operation_id=" + operationId);

  const requiredFields = [
    "userId",
    "userName",
    "titre",
    "nom",
    "prenom",
    "cinNumber",
    "dateNaissance",
    "lieuNaissance",
    "adresseCin",
    "dateExpirationCin",
    "telephone",
    "ville",
    "adresse",
    "operator",
  ];

  requiredFields.forEach((field) => {
    if (!body[field]) {
      throw new Error(`${field} is required`);
    }
  });

  const userId = String(body.userId || "").trim();
  const normalizedTelephone = normalizeMoroccanPhone(body.telephone);

  if (!isValidMoroccanPhone(normalizedTelephone)) {
    throw new Error("Invalid Moroccan phone number");
  }

  const operator = normalizeWafacashOperator(body.operator);
  const titre = normalizeWafacashTitre(body.titre);

  const normalizedDateNaissance = normalizeDateDdMmYyyySlashes(body.dateNaissance, "date_naissance");
  const normalizedDateExpirationCin = normalizeDateDdMmYyyySlashes(body.dateExpirationCin, "date_expiration_cin");

  const hasLatitude = body.latitude !== undefined && body.latitude !== null && body.latitude !== "";
  const hasLongitude = body.longitude !== undefined && body.longitude !== null && body.longitude !== "";

  if (!hasLatitude || !hasLongitude || !body.localisationLink) {
    throw new Error("Location is required");
  }

  const latitude = String(body.latitude).trim();
  const longitude = String(body.longitude).trim();
  const localisationLink = String(body.localisationLink || "").trim();

  if (!body.cinRecto || !body.cinVerso || !body.photoLocal) {
    throw new Error("All files are required");
  }

  const rootFolder = DriveApp.getFolderById(DRIVE_FOLDER_ID);
  const wafacashFolder = getOrCreateChildFolder(rootFolder, "Wafacash");
  const folder = getOrCreatePersonFolder(wafacashFolder, body.nom, body.prenom);

  const wafacashId = generateWafacashId();

  Logger.log("before upload files: " + (Date.now() - start));

  const cinRecto = uploadBase64File(folder, body.cinRecto, wafacashId, buildFileLabel("cin_recto", body.nom, body.prenom));
  Logger.log("after cinRecto upload: " + (Date.now() - start));
  const cinVerso = uploadBase64File(folder, body.cinVerso, wafacashId, buildFileLabel("cin_verso", body.nom, body.prenom));
  Logger.log("after cinVerso upload: " + (Date.now() - start));
  const photoLocal = uploadBase64File(folder, body.photoLocal, wafacashId, buildFileLabel("photo_local", body.nom, body.prenom));
  Logger.log("after photoLocal upload: " + (Date.now() - start));

  const sheet = getOrCreateWafacashSheet();

  var lastRow;
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    // Inserted first, anchored on "wafacash_id" (always stable at column 2):
    // must run before the cin_number/date_naissance/date_expiration_cin
    // inserts below, since those anchor on "prenom" via a fresh lookup each
    // time and would otherwise capture stale indices once titre lands to
    // their left.
    ensureColumnExists(sheet, "titre", "wafacash_id");
    ensureWafacashTelephoneColumn(sheet);
    ensureColumnExists(sheet, "operator", "telephone");
    ensureColumnExists(sheet, "ville", "operator");
    ensureWafacashPhotoLocalColumn(sheet);
    ensureColumnExists(sheet, "operation_id", "created_by_username");
    ensureColumnExists(sheet, "status", "photo_local_url");
    ensureColumnExists(sheet, "first_recharge", "status");
    ensureColumnExists(sheet, "cin_number", "prenom");
    const dateNaissanceColumnIndex = ensureColumnExists(sheet, "date_naissance", "cin_number");
    ensureColumnExists(sheet, "lieu_naissance", "date_naissance");
    ensureColumnExists(sheet, "adresse_cin", "lieu_naissance");
    const dateExpirationCinColumnIndex = ensureColumnExists(sheet, "date_expiration_cin", "adresse_cin");
    // Looked up fresh (not from ensureWafacashTelephoneColumn's return value)
    // because the cin_number..date_expiration_cin inserts above land to the
    // left of "telephone" and shift its real column index.
    const telephoneColumnIndex = getSheetColumnMap(sheet).telephone;

    sheet.appendRow([
      new Date(),
      wafacashId,
      titre,
      body.nom,
      body.prenom,
      body.cinNumber,
      "", // date_naissance written as text below — a "dd/MM/yyyy" string gets auto-converted to a Date by Sheets otherwise, same trick as telephone
      body.lieuNaissance,
      body.adresseCin,
      "", // date_expiration_cin written as text below, same reason as date_naissance
      "", // telephone written as text below to preserve leading 0 (same trick as createClient/createAgent)
      operator,
      body.ville,
      body.adresse,
      latitude,
      longitude,
      localisationLink,
      cinRecto.url,
      cinVerso.url,
      photoLocal.url,
      "inactive", // status — new Wafacash submissions always start inactive
      "", // first_recharge — not collected on create
      userId,
      body.userName,
      operationId,
    ]);

    lastRow = sheet.getLastRow();

    sheet
      .getRange(lastRow, telephoneColumnIndex)
      .setNumberFormat("@")
      .setValue("'" + normalizedTelephone);

    sheet
      .getRange(lastRow, dateNaissanceColumnIndex)
      .setNumberFormat("@")
      .setValue("'" + normalizedDateNaissance);

    sheet
      .getRange(lastRow, dateExpirationCinColumnIndex)
      .setNumberFormat("@")
      .setValue("'" + normalizedDateExpirationCin);

    Logger.log("after sheet append: " + (Date.now() - start));
    logSheetWrite(operationId, sheet, lastRow, "wafacash_id", wafacashId);
  } catch (sheetError) {
    appendJsonBackup("wafacash", {
      event: "createWafacash_failed",
      status: "sheet_failed",
      created_at: formatDate(new Date()),
      operation_id: operationId,
      error_message: String(sheetError.message || sheetError),
      user_id: userId,
      username: body.userName,
      titre: titre,
      nom: body.nom,
      prenom: body.prenom,
      cin_number: body.cinNumber,
      date_naissance: normalizedDateNaissance,
      lieu_naissance: body.lieuNaissance,
      adresse_cin: body.adresseCin,
      date_expiration_cin: normalizedDateExpirationCin,
      telephone: normalizedTelephone,
      ville: body.ville,
      adresse: body.adresse,
      operator: operator,
      cin_recto_url: cinRecto.url,
      cin_verso_url: cinVerso.url,
      photo_local_url: photoLocal.url,
      latitude: latitude,
      longitude: longitude,
      localisation_link: localisationLink
    });
    throw sheetError;
  } finally {
    lock.releaseLock();
  }

  appendJsonBackup("wafacash", {
    event: "createWafacash_success",
    status: "sheet_saved",
    created_at: formatDate(new Date()),
    row_number: lastRow,
    operation_id: operationId,
    user_id: userId,
    username: body.userName,
    titre: titre,
    nom: body.nom,
    prenom: body.prenom,
    cin_number: body.cinNumber,
    date_naissance: normalizedDateNaissance,
    lieu_naissance: body.lieuNaissance,
    adresse_cin: body.adresseCin,
    date_expiration_cin: normalizedDateExpirationCin,
    telephone: normalizedTelephone,
    ville: body.ville,
    adresse: body.adresse,
    operator: operator,
    cin_recto_url: cinRecto.url,
    cin_verso_url: cinVerso.url,
    photo_local_url: photoLocal.url,
    latitude: latitude,
    longitude: longitude,
    localisation_link: localisationLink,
    wafacash_status: "inactive",
    first_recharge: ""
  });

  Logger.log("after backup: " + (Date.now() - start));

  // ---- Official ("TPE Personne Phisique" / Integra) export ----
  // Runs only after the internal save and backup above are fully committed.
  // Wrapped so that nothing here — the export itself, or even failing to
  // record its own outcome — can ever turn this into an error response;
  // internal Wafacash creation is already done and is the source of truth.
  try {
    var officialExportStatus = "failed";
    var officialExportError = "";
    try {
      exportWafacashToOfficialSheet(wafacashId, {
        titre: titre,
        nom: body.nom,
        prenom: body.prenom,
        cinNumber: body.cinNumber,
        dateNaissance: normalizedDateNaissance,
        lieuNaissance: body.lieuNaissance,
        adresseCin: body.adresseCin,
        dateExpirationCin: normalizedDateExpirationCin,
        telephone: normalizedTelephone,
        operator: operator,
        ville: body.ville,
        adresse: body.adresse,
      });
      officialExportStatus = "success";
    } catch (exportError) {
      officialExportError = String(exportError.message || exportError);
      Logger.log("official export failed — operation_id=" + operationId + " error=" + officialExportError);
    }
    markOfficialExportResult(sheet, lastRow, officialExportStatus, officialExportError);
  } catch (markError) {
    Logger.log("failed to mark official export result — operation_id=" + operationId + " error=" + String(markError.message || markError));
  }

  Logger.log("createWafacash done: " + (Date.now() - start));

  return jsonResponse({
    success: true,
    message: "Le formulaire Wafacash a été enregistré avec succès",
    wafacash_id: wafacashId,
    operation_id: operationId,
  });
}

function handleGetWafacash(body) {
  const userId = String(body.userId || "").trim();

  if (!userId) {
    throw new Error("userId is required");
  }

  const spreadsheet = getSpreadsheet();
  const sheet = spreadsheet.getSheetByName(WAFACASH_SHEET_NAME);

  if (!sheet) {
    return jsonResponse({ success: true, wafacash: [] });
  }

  ensureColumnExists(sheet, "titre", "wafacash_id");
  ensureWafacashTelephoneColumn(sheet);
  ensureColumnExists(sheet, "operator", "telephone");
  ensureColumnExists(sheet, "ville", "operator");
  ensureWafacashPhotoLocalColumn(sheet);
  ensureColumnExists(sheet, "status", "photo_local_url");
  ensureColumnExists(sheet, "first_recharge", "status");
  ensureColumnExists(sheet, "cin_number", "prenom");
  ensureColumnExists(sheet, "date_naissance", "cin_number");
  ensureColumnExists(sheet, "lieu_naissance", "date_naissance");
  ensureColumnExists(sheet, "adresse_cin", "lieu_naissance");
  ensureColumnExists(sheet, "date_expiration_cin", "adresse_cin");

  const values = sheet.getDataRange().getValues();

  if (values.length < 2) {
    return jsonResponse({ success: true, wafacash: [] });
  }

  const headers = values[0];
  const rows = values.slice(1);

  const isAdmin = getUserRole(userId) === "admin";

  const wafacash = rows
    .map((row) => rowToObject(headers, row))
    .filter((w) => {
      if (isAdmin) return true;
      return String(w.created_by_user_id || "").trim() === userId;
    })
    .map((w) => ({
      created_at: formatDate(w.created_at),
      wafacash_id: w.wafacash_id || "",
      titre: w.titre || "",
      nom: w.nom || "",
      prenom: w.prenom || "",
      cin_number: w.cin_number || "",
      date_naissance: w.date_naissance || "",
      lieu_naissance: w.lieu_naissance || "",
      adresse_cin: w.adresse_cin || "",
      date_expiration_cin: w.date_expiration_cin || "",
      telephone: w.telephone || "",
      ville: w.ville || "",
      adresse: w.adresse || "",
      operator: w.operator || "",
      latitude: w.latitude || "",
      longitude: w.longitude || "",
      localisation_link: w.localisation_link || "",
      cin_recto_url: w.cin_recto_url || "",
      cin_verso_url: w.cin_verso_url || "",
      photo_local_url: w.photo_local_url || "",
      status: normalizeWafacashStatusForDisplay(w.status),
      first_recharge: w.first_recharge || "",
      created_by_user_id: w.created_by_user_id || "",
      created_by_username: w.created_by_username || "",
      operation_id: w.operation_id || "",
    }));

  return jsonResponse({ success: true, wafacash });
}

function handleUpdateWafacash(body) {
  var userId = String(body.userId || "").trim();
  if (!userId) {
    return jsonResponse({ success: false, message: "userId is required" });
  }

  var wafacashId = String(body.wafacash_id || "").trim();
  if (!wafacashId) {
    return jsonResponse({ success: false, message: "wafacash_id is required" });
  }

  var status;
  try {
    status = normalizeWafacashStatus(body.status);
  } catch (err) {
    return jsonResponse({ success: false, message: String(err.message || err) });
  }

  var firstRecharge = String(body.first_recharge || "").trim();

  var sheet = getOrCreateWafacashSheet();
  ensureWafacashTelephoneColumn(sheet);
  ensureWafacashPhotoLocalColumn(sheet);
  var statusColumnIndex = ensureColumnExists(sheet, "status", "photo_local_url");
  var firstRechargeColumnIndex = ensureColumnExists(sheet, "first_recharge", "status");

  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var rows = values.slice(1);
  var isAdmin = getUserRole(userId) === "admin";

  var targetRowIndex = -1;
  for (var i = 0; i < rows.length; i++) {
    var w = rowToObject(headers, rows[i]);
    if (String(w.wafacash_id || "").trim() === wafacashId) {
      if (!isAdmin && String(w.created_by_user_id || "").trim() !== userId) {
        return jsonResponse({ success: false, message: "Accès refusé" });
      }
      targetRowIndex = i + 2; // +1 for header row, +1 for 1-based index
      break;
    }
  }

  if (targetRowIndex === -1) {
    return jsonResponse({ success: false, message: "Wafacash non trouvé" });
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    sheet.getRange(targetRowIndex, statusColumnIndex).setValue(status);
    sheet.getRange(targetRowIndex, firstRechargeColumnIndex).setValue(firstRecharge);
  } finally {
    lock.releaseLock();
  }

  appendJsonBackup("wafacash", {
    event: "updateWafacash_success",
    status: "updated",
    created_at: formatDate(new Date()),
    requester_id: userId,
    wafacash_id: wafacashId,
    new_status: status,
    first_recharge: firstRecharge
  });

  return jsonResponse({ success: true, message: "Wafacash mis à jour avec succès" });
}

function handleCreateWePayPro(body) {
  var start = Date.now();
  const operationId = generateOperationId("WPP");
  Logger.log("createWePayPro start — operation_id=" + operationId);

  const requiredFields = [
    "userId",
    "userName",
    "numeroDossier",
    "nom",
    "prenom",
    "cin",
    "ville",
    "telephone",
    "operator",
    "latitude",
    "longitude",
    "localisationLink",
  ];

  requiredFields.forEach((field) => {
    if (!body[field]) {
      throw new Error(`${field} is required`);
    }
  });

  const userId = String(body.userId || "").trim();
  const dossierNumber = normalizeDossierNumber(body.numeroDossier);

  const normalizedTelephone = normalizeMoroccanPhone(body.telephone);

  if (!isValidMoroccanPhone(normalizedTelephone)) {
    throw new Error("Invalid Moroccan phone number");
  }

  const operator = String(body.operator || "").trim().toUpperCase();

  if (!ALLOWED_OPERATORS.includes(operator)) {
    throw new Error("Invalid operator");
  }

  const latitude = String(body.latitude || "").trim();
  const longitude = String(body.longitude || "").trim();
  const localisationLink = String(body.localisationLink || "").trim();

  if (!latitude || !longitude || !localisationLink) {
    throw new Error("Location is required");
  }

  if (!body.cinRecto || !body.cinVerso || !body.pieceJointe) {
    throw new Error("All files are required");
  }

  const rootFolder = DriveApp.getFolderById(DRIVE_FOLDER_ID);
  const wePayProFolder = getOrCreateChildFolder(rootFolder, "We pay pro Form");
  const folder = getOrCreatePersonFolder(wePayProFolder, body.nom, body.prenom);

  const wePayProId = generateWePayProId();

  Logger.log("before upload files: " + (Date.now() - start));

  const cinRecto = uploadBase64File(folder, body.cinRecto, wePayProId, buildFileLabel("cin_recto", body.nom, body.prenom));
  Logger.log("after cinRecto upload: " + (Date.now() - start));
  const cinVerso = uploadBase64File(folder, body.cinVerso, wePayProId, buildFileLabel("cin_verso", body.nom, body.prenom));
  Logger.log("after cinVerso upload: " + (Date.now() - start));
  const pieceJointe = uploadBase64File(folder, body.pieceJointe, wePayProId, buildFileLabel("piece_jointe", body.nom, body.prenom));
  Logger.log("after pieceJointe upload: " + (Date.now() - start));

  const sheet = getOrCreateWePayProSheet();

  var lastRow;
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    ensureColumnExists(sheet, "operation_id", "created_by_username");

    sheet.appendRow([
      new Date(),
      dossierNumber,
      body.nom,
      body.prenom,
      body.cin,
      body.ville,
      "", // telephone written as text below to preserve leading 0 (same trick as createClient/createAgent)
      operator,
      cinRecto.url,
      cinVerso.url,
      pieceJointe.url,
      latitude,
      longitude,
      localisationLink,
      userId,
      body.userName,
      operationId,
    ]);

    lastRow = sheet.getLastRow();
    const telephoneColumnIndex = 7; // created_at, dossier_number, nom, prenom, cin, ville, telephone

    sheet
      .getRange(lastRow, telephoneColumnIndex)
      .setNumberFormat("@")
      .setValue("'" + normalizedTelephone);

    Logger.log("after sheet append: " + (Date.now() - start));
    logSheetWrite(operationId, sheet, lastRow, "dossier_number", dossierNumber);
  } catch (sheetError) {
    appendJsonBackup("wepaypro", {
      event: "createWePayPro_failed",
      status: "sheet_failed",
      created_at: formatDate(new Date()),
      operation_id: operationId,
      error_message: String(sheetError.message || sheetError),
      user_id: userId,
      username: body.userName,
      dossier_number: dossierNumber,
      nom: body.nom,
      prenom: body.prenom,
      cin: body.cin,
      ville: body.ville,
      telephone: normalizedTelephone,
      operator: operator,
      cin_recto_url: cinRecto.url,
      cin_verso_url: cinVerso.url,
      piece_jointe_url: pieceJointe.url,
      latitude: latitude,
      longitude: longitude,
      localisation_link: localisationLink
    });
    throw sheetError;
  } finally {
    lock.releaseLock();
  }

  appendJsonBackup("wepaypro", {
    event: "createWePayPro_success",
    status: "sheet_saved",
    created_at: formatDate(new Date()),
    row_number: lastRow,
    operation_id: operationId,
    user_id: userId,
    username: body.userName,
    dossier_number: dossierNumber,
    nom: body.nom,
    prenom: body.prenom,
    cin: body.cin,
    ville: body.ville,
    telephone: normalizedTelephone,
    operator: operator,
    cin_recto_url: cinRecto.url,
    cin_verso_url: cinVerso.url,
    piece_jointe_url: pieceJointe.url,
    latitude: latitude,
    longitude: longitude,
    localisation_link: localisationLink
  });

  Logger.log("after backup: " + (Date.now() - start));
  Logger.log("createWePayPro done: " + (Date.now() - start));

  return jsonResponse({
    success: true,
    message: "We Pay Pro enregistré avec succès",
    dossier_number: dossierNumber,
    operation_id: operationId,
  });
}

function handleGetWePayPro(body) {
  const userId = String(body.userId || "").trim();

  if (!userId) {
    throw new Error("userId is required");
  }

  const spreadsheet = getSpreadsheet();
  const sheet = spreadsheet.getSheetByName(WE_PAY_PRO_SHEET_NAME);

  if (!sheet) {
    return jsonResponse({ success: true, wepaypro: [] });
  }

  const values = sheet.getDataRange().getValues();

  if (values.length < 2) {
    return jsonResponse({ success: true, wepaypro: [] });
  }

  const headers = values[0];
  const rows = values.slice(1);

  const isAdmin = getUserRole(userId) === "admin";

  const wepaypro = rows
    .map((row) => rowToObject(headers, row))
    .filter((w) => {
      if (isAdmin) return true;
      return String(w.created_by_user_id || "").trim() === userId;
    })
    .map((w) => ({
      created_at: formatDate(w.created_at),
      dossier_number: w.dossier_number || "",
      nom: w.nom || "",
      prenom: w.prenom || "",
      cin: w.cin || "",
      ville: w.ville || "",
      telephone: w.telephone || "",
      operator: w.operator || "",
      cin_recto_url: w.cin_recto_url || "",
      cin_verso_url: w.cin_verso_url || "",
      piece_jointe_url: w.piece_jointe_url || "",
      latitude: w.latitude || "",
      longitude: w.longitude || "",
      localisation_link: w.localisation_link || "",
      created_by_user_id: w.created_by_user_id || "",
      created_by_username: w.created_by_username || "",
      operation_id: w.operation_id || "",
    }));

  return jsonResponse({ success: true, wepaypro });
}

function handleCreateUser(body) {
  var requesterId = String(body.requesterId || "").trim();
  if (getUserRole(requesterId) !== "admin") {
    return jsonResponse({ success: false, message: "Accès refusé" });
  }

  var username = String(body.username || "").trim();
  var password = String(body.password || "").trim();
  var name     = String(body.name || "").trim();

  if (!username || !password || !name) {
    throw new Error("username, password et name sont requis");
  }

  var sheet   = getSheet(USERS_SHEET_NAME);
  var values  = sheet.getDataRange().getValues();
  var headers = values[0];
  var rows    = values.slice(1);

  var exists = rows
    .map(function(row) { return rowToObject(headers, row); })
    .some(function(u) {
      return String(u.username || "").trim().toLowerCase() === username.toLowerCase();
    });

  if (exists) {
    throw new Error("Ce nom d'utilisateur est déjà utilisé");
  }

  var colMap = getSheetColumnMap(sheet);
  var newRow = new Array(sheet.getLastColumn()).fill("");
  var userId = generateUserId();

  if (colMap.user_id)  newRow[colMap.user_id  - 1] = userId;
  if (colMap.username) newRow[colMap.username  - 1] = username;
  if (colMap.password) newRow[colMap.password  - 1] = password;
  if (colMap.name)     newRow[colMap.name      - 1] = name;
  if (colMap.status)   newRow[colMap.status    - 1] = "active";
  if (colMap.role)     newRow[colMap.role      - 1] = "commercial"; // always commercial — admin creation not supported from UI

  sheet.appendRow(newRow);

  appendJsonBackup("users", {
    event: "createUser_success",
    created_at: formatDate(new Date()),
    requester_id: requesterId,
    new_user_id: userId,
    username: username,
    name: name,
    role: "commercial"
  });

  return jsonResponse({
    success: true,
    message: "Utilisateur créé avec succès",
    user_id: userId,
  });
}

function handleGetUsers(body) {
  var requesterId = String(body.requesterId || "").trim();
  if (getUserRole(requesterId) !== "admin") {
    return jsonResponse({ success: false, message: "Accès refusé" });
  }

  var sheet  = getSheet(USERS_SHEET_NAME);
  var values = sheet.getDataRange().getValues();

  if (values.length < 2) {
    return jsonResponse({ success: true, users: [] });
  }

  var headers = values[0];
  var rows    = values.slice(1);

  var users = rows
    .map(function(row) { return rowToObject(headers, row); })
    .filter(function(u) { return String(u.username || "").trim() !== ""; })
    .map(function(u) {
      return {
        user_id:  String(u.user_id  || ""),
        username: String(u.username || ""),
        name:     String(u.name     || ""),
        role:     String(u.role || "").trim().toLowerCase() === "admin" ? "admin" : "commercial",
        status:   String(u.status   || ""),
      };
    });

  return jsonResponse({ success: true, users: users });
}

function handleUpdateUser(body) {
  var requesterId = String(body.requesterId || "").trim();
  if (getUserRole(requesterId) !== "admin") {
    return jsonResponse({ success: false, message: "Accès refusé" });
  }

  var targetUserId = String(body.user_id || "").trim();
  var name         = String(body.name || "").trim();
  var username     = String(body.username || "").trim();
  var status       = String(body.status || "").trim().toLowerCase();
  var password     = String(body.password || "").trim();

  if (!targetUserId || !name || !username) {
    return jsonResponse({ success: false, message: "user_id, name et username sont requis" });
  }

  if (status !== "active" && status !== "blocked") {
    return jsonResponse({ success: false, message: "Statut invalide. Valeurs acceptées : active, blocked" });
  }

  if (requesterId === targetUserId && status === "blocked") {
    return jsonResponse({ success: false, message: "Vous ne pouvez pas bloquer votre propre compte." });
  }

  var sheet   = getSheet(USERS_SHEET_NAME);
  var values  = sheet.getDataRange().getValues();
  var headers = values[0];
  var rows    = values.slice(1);

  var targetRowIndex = -1;
  for (var i = 0; i < rows.length; i++) {
    var u = rowToObject(headers, rows[i]);
    if (String(u.user_id || "").trim() === targetUserId) {
      targetRowIndex = i + 2; // +1 for header row, +1 for 1-based index
      break;
    }
  }

  if (targetRowIndex === -1) {
    return jsonResponse({ success: false, message: "Utilisateur non trouvé" });
  }

  var usernameConflict = rows
    .map(function(row) { return rowToObject(headers, row); })
    .some(function(u) {
      return String(u.user_id || "").trim() !== targetUserId &&
             String(u.username || "").trim().toLowerCase() === username.toLowerCase();
    });

  if (usernameConflict) {
    return jsonResponse({ success: false, message: "Ce nom d'utilisateur est déjà utilisé" });
  }

  var colMap = getSheetColumnMap(sheet);

  if (!colMap.status) {
    return jsonResponse({ success: false, message: "La colonne status est manquante dans la feuille Users." });
  }

  if (colMap.name)     sheet.getRange(targetRowIndex, colMap.name).setValue(name);
  if (colMap.username) sheet.getRange(targetRowIndex, colMap.username).setValue(username);
  sheet.getRange(targetRowIndex, colMap.status).setValue(status);
  if (password && colMap.password) sheet.getRange(targetRowIndex, colMap.password).setValue(password);
  // role is intentionally never updated here

  appendJsonBackup("users", {
    event: "updateUser_success",
    created_at: formatDate(new Date()),
    requester_id: requesterId,
    target_user_id: targetUserId,
    username: username,
    name: name,
    status: status,
    password_updated: password ? true : false
  });

  return jsonResponse({ success: true, message: "Utilisateur mis à jour avec succès" });
}

function generateUserId() {
  var now = new Date();
  var timestamp = Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyyMMddHHmmss");
  var random = Math.floor(Math.random() * 9000) + 1000;
  return "U" + timestamp + random;
}

function getSheetColumnMap(sheet) {
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var map = {};
  headers.forEach(function(h, i) {
    map[String(h).trim()] = i + 1;
  });
  return map;
}

function generateAgentPdf(folder, agentInfo, fileIds) {
  var docName = agentInfo.nom + " " + agentInfo.prenom;
  Logger.log("generateAgentPdf: start — " + docName);

  var doc = DocumentApp.create(docName);
  Logger.log("generateAgentPdf: doc created — id=" + doc.getId());

  var body = doc.getBody();

  var titlePara = body.appendParagraph(docName);
  titlePara.setHeading(DocumentApp.ParagraphHeading.HEADING1);
  titlePara.setAlignment(DocumentApp.HorizontalAlignment.CENTER);

  body.appendParagraph("");
  body.appendParagraph("Téléphone : " + agentInfo.telephone);
  body.appendParagraph("Email : " + agentInfo.email);
  body.appendParagraph("Type agent : " + agentInfo.typeAgent);
  body.appendParagraph("");

  var locPara = body.appendParagraph("Localisation du local : ");
  locPara.appendText(agentInfo.localisationLink).setLinkUrl(agentInfo.localisationLink);
  body.appendParagraph("");

  var sections = [
    { label: "Photo document",           fileId: fileIds.photoDocument },
    { label: "CIN Recto",                fileId: fileIds.cinRecto },
    { label: "CIN Verso",                fileId: fileIds.cinVerso },
    { label: "Photo du local / magasin", fileId: fileIds.photoLocal },
  ];

  sections.forEach(function(section) {
    Logger.log("generateAgentPdf: inserting image — " + section.label + " fileId=" + section.fileId);
    body.appendParagraph(section.label).setHeading(DocumentApp.ParagraphHeading.HEADING2);
    try {
      var imageBlob = DriveApp.getFileById(section.fileId).getBlob();
      var image = body.appendImage(imageBlob);
      var originalWidth = image.getWidth();
      var originalHeight = image.getHeight();
      var maxWidth = 400;
      if (originalWidth > maxWidth) {
        var ratio = maxWidth / originalWidth;
        image.setWidth(maxWidth).setHeight(Math.round(originalHeight * ratio));
      }
    } catch (imgErr) {
      Logger.log("generateAgentPdf: image insert failed — " + section.label + " — " + imgErr.message);
      body.appendParagraph("[Image non disponible]");
    }
    body.appendParagraph("");
  });

  doc.saveAndClose();
  Logger.log("generateAgentPdf: doc saved, exporting PDF");

  var docFile = DriveApp.getFileById(doc.getId());
  var pdfBlob = docFile.getAs("application/pdf");
  pdfBlob.setName(docName + ".pdf");

  var pdfFile = folder.createFile(pdfBlob);
  pdfFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  docFile.setTrashed(true);

  Logger.log("generateAgentPdf: done — pdfId=" + pdfFile.getId());
  return "https://drive.google.com/file/d/" + pdfFile.getId() + "/view";
}

function getAgentPdfColumnIndex(sheet) {
  var lastCol = sheet.getLastColumn();
  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var idx = headers.indexOf("agent_pdf_url");
  if (idx >= 0) {
    return idx + 1;
  }
  // Column not found — add it to the end of the header row
  var newColIndex = lastCol + 1;
  sheet.getRange(1, newColIndex).setValue("agent_pdf_url");
  return newColIndex;
}

function sanitizeFolderName(value) {
  const raw = String(value || "").trim();
  const cleaned = raw.replace(/[\\/:*?"<>|]/g, "").trim().replace(/\s+/g, "-");
  return cleaned || "sans-nom";
}

function getOrCreatePersonFolder(parentFolder, nom, prenom) {
  const folderName = `${sanitizeFolderName(nom)}-${sanitizeFolderName(prenom)}`;
  const existing = parentFolder.getFoldersByName(folderName);
  if (existing.hasNext()) {
    return existing.next();
  }
  return parentFolder.createFolder(folderName);
}

function buildFileLabel(baseLabel, nom, prenom) {
  return baseLabel + "_" + sanitizeFolderName(nom) + "-" + sanitizeFolderName(prenom);
}

function uploadBase64File(folder, fileData, clientId, label) {
  if (!fileData || !fileData.base64) {
    throw new Error(`${label} file is missing`);
  }

  const originalName = fileData.name || `${label}`;
  const extension = getExtensionFromName(originalName);
  const contentType = getContentType(fileData.type, extension);

  const safeFileName = `${clientId}_${label}_${Date.now()}${extension}`;

  const bytes = Utilities.base64Decode(fileData.base64);

  if (bytes.length > MAX_FILE_SIZE_BYTES) {
    throw new Error(`${label} file exceeds 10 MB`);
  }

  const blob = Utilities.newBlob(bytes, contentType, safeFileName);

  const file = folder.createFile(blob);

  // باش الرابط يتحل لأي واحد عندو link
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  const fileId = file.getId();

  return {
    url: `https://drive.google.com/file/d/${fileId}/view`,
    fileId: fileId,
  };
}

function normalizeMoroccanPhone(value) {
  return String(value || "").replace(/\s/g, "");
}

function isValidMoroccanPhone(value) {
  return /^(05|06|07)\d{8}$/.test(value);
}

const WAFACASH_ALLOWED_STATUSES = ["inactive", "active"];

// Throws on an explicitly-invalid status; used by handleUpdateWafacash to
// validate caller input. Empty/missing defaults to "inactive".
function normalizeWafacashStatus(value) {
  var status = String(value || "").trim().toLowerCase();
  if (!status) return "inactive";
  if (WAFACASH_ALLOWED_STATUSES.indexOf(status) === -1) {
    throw new Error("Invalid Wafacash status");
  }
  return status;
}

// Never throws — used when reading existing sheet rows so old/blank/garbage
// status values can't crash handleGetWafacash.
function normalizeWafacashStatusForDisplay(value) {
  var status = String(value || "").trim().toLowerCase();
  return WAFACASH_ALLOWED_STATUSES.indexOf(status) !== -1 ? status : "inactive";
}

const WAFACASH_ALLOWED_OPERATORS = ["IAM", "INWI", "ORANGE"];

// Throws on a missing/invalid operator; used by handleCreateWafacash to
// validate caller input (mirrors normalizeWafacashStatus).
function normalizeWafacashOperator(value) {
  var operator = String(value || "").trim().toUpperCase();
  if (WAFACASH_ALLOWED_OPERATORS.indexOf(operator) === -1) {
    throw new Error("Invalid Wafacash operator");
  }
  return operator;
}

const WAFACASH_ALLOWED_TITRES = ["Mr", "Ms"];

// Throws on a missing/invalid titre; used by handleCreateWafacash to
// validate caller input (mirrors normalizeWafacashOperator). Case-sensitive
// on purpose — these are exact display values, not normalized codes like
// the Wafacash operator.
function normalizeWafacashTitre(value) {
  var titre = String(value || "").trim();
  if (WAFACASH_ALLOWED_TITRES.indexOf(titre) === -1) {
    throw new Error("Invalid Wafacash titre");
  }
  return titre;
}

// Normalizes a Wafacash CIN date (date_naissance / date_expiration_cin) to a
// strict "dd/MM/yyyy" text string. Accepts dd/MM/yyyy, d/M/yyyy, dd.MM.yyyy,
// d.M.yyyy, dd-MM-yyyy, d-M-yyyy, ddMMyyyy, and the native <input type="date">
// value yyyy-MM-dd. Throws on anything that isn't a real calendar date,
// matching the throw-based validation style used elsewhere in this handler
// (invalid phone, invalid operator, etc.).
function normalizeDateDdMmYyyySlashes(value, fieldName) {
  var raw = String(value || "").trim();
  if (!raw) {
    throw new Error(`${fieldName} is required`);
  }

  var day, month, year;

  if (/^\d{8}$/.test(raw)) {
    day = raw.slice(0, 2);
    month = raw.slice(2, 4);
    year = raw.slice(4, 8);
  } else {
    var isoMatch = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/); // yyyy-MM-dd
    var dmyMatch = raw.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/); // d/M/yyyy, d.M.yyyy, d-M-yyyy

    if (isoMatch) {
      year = isoMatch[1];
      month = isoMatch[2];
      day = isoMatch[3];
    } else if (dmyMatch) {
      day = dmyMatch[1];
      month = dmyMatch[2];
      year = dmyMatch[3];
    } else {
      throw new Error(`${fieldName} has an invalid date format`);
    }
  }

  day = day.length === 1 ? "0" + day : day;
  month = month.length === 1 ? "0" + month : month;

  var dayNum = Number(day);
  var monthNum = Number(month);
  var yearNum = Number(year);

  var check = new Date(yearNum, monthNum - 1, dayNum);
  var isRealDate =
    check.getFullYear() === yearNum &&
    check.getMonth() === monthNum - 1 &&
    check.getDate() === dayNum;

  if (!isRealDate || yearNum < 1900 || yearNum > 2099) {
    throw new Error(`${fieldName} is not a valid date`);
  }

  return day + "/" + month + "/" + year;
}

// ============================================================================
// Official Wafacash export ("TPE Personne Phisique" tab, Integra-bound sheet)
// ============================================================================
// This is a different physical spreadsheet from SPREADSHEET_ID. The target
// tab is a field-specification sheet (Champ in column A, spec/validation
// info in B-E) — real per-record data is never appended as a row or a new
// tab; each successful export claims the next empty column starting at F
// and writes one value per matching label row.
const OFFICIAL_SPREADSHEET_ID = "1ukL3zQD562rtCNePSErfgN6jDZHEskJv";
const OFFICIAL_TPE_SHEET_NAME = "TPE Personne Phisique";
const OFFICIAL_EXPORT_START_COLUMN = 6; // column F — the former example columns (F/G) have been removed, so real exports now start here

// Presence of a value in any one of these rows is enough to say a column is
// already used by a prior export; used to find the next free column.
const OFFICIAL_EXPORT_ANCHOR_LABELS = ["Type commerçant", "Nom", "Prénom", "Tel", "N° Pièce d'identité"];

// Written with the apostrophe + "@" text-forcing trick (same as internal
// telephone/date columns) so Sheets never auto-converts a dd/MM/yyyy date
// string or a leading-zero phone/ID number into a number or an actual Date.
const OFFICIAL_EXPORT_TEXT_LABELS = ["Tel", "N° Pièce d'identité", "Date de naissance", "Date Expiration"];

// rec fields: titre, nom, prenom, cinNumber, dateNaissance, lieuNaissance,
// adresseCin, dateExpirationCin, telephone, operator, ville, adresse — all
// already normalized/validated the same way the internal sheet/backup use.
function buildOfficialFieldValues(rec) {
  return {
    "Type commerçant": "TPE",
    "Raison sociale": "Personne Physique",
    "Secteur Activité": "Epicier",
    "Patente": "",
    "Activité": "Commercant",
    "Registre de commerce": "Sans",
    "Centre d'immatr.": "Sans",
    "Adresse du commerce": rec.adresse,
    "ICE": "",
    "Taxe professionnelle": "Sans",
    "Identifiant fiscal": "Sans",
    "Adresse courrier": "",
    "Titre": rec.titre,
    "Date de naissance": rec.dateNaissance,
    "Nom": rec.nom,
    "Prénom": rec.prenom,
    "Tel": rec.telephone,
    "Operateur": rec.operator,
    "Email": "",
    "Ville": rec.ville,
    "Code postal": "",
    "Lieu de naissance": rec.lieuNaissance,
    // Written to every row matching this label — the sheet has "Nationalité"
    // twice, and both must receive "MAR" (see getOfficialFieldRowMap).
    "Nationalité": "MAR",
    "Adresse": rec.adresseCin,
    "RIB 1": "",
    // Placeholder literal value — the real target sheet expects a numeric
    // code (01-07), not the label, per the Integra spec. Left as "CIN" per
    // explicit instruction until the real code is confirmed.
    "Type pièce (CIN / Passeport / Carte Séjour)": "CIN",
    "N° Pièce d'identité": rec.cinNumber,
    "Date Expiration": rec.dateExpirationCin,
  };
}

// Maps each non-empty column A label to every row number it appears on
// (handles "Nationalité" appearing twice) so writes and the anchor-column
// scan below both naturally cover duplicate labels without special-casing.
function getOfficialFieldRowMap(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 1) return {};
  var labelValues = sheet.getRange(1, 1, lastRow, 1).getValues();
  var rowsByLabel = {};
  labelValues.forEach(function (rowArr, i) {
    var label = String(rowArr[0] || "").trim();
    if (!label) return;
    if (!rowsByLabel[label]) rowsByLabel[label] = [];
    rowsByLabel[label].push(i + 1);
  });
  return rowsByLabel;
}

// Finds the first column at/after OFFICIAL_EXPORT_START_COLUMN where every
// anchor-label row is empty. Reads each anchor row once across the full
// scan width (a handful of range reads, not per-cell) rather than guessing
// or hardcoding a column number.
function findNextOfficialExportColumn(sheet, rowsByLabel) {
  var anchorRows = OFFICIAL_EXPORT_ANCHOR_LABELS
    .map(function (label) { return rowsByLabel[label] && rowsByLabel[label][0]; })
    .filter(function (row) { return !!row; });

  if (!anchorRows.length) {
    throw new Error("Could not locate any anchor label in official sheet column A — check label text matches the template exactly");
  }

  var lastCol = sheet.getLastColumn();
  var scanWidth = Math.max(lastCol - OFFICIAL_EXPORT_START_COLUMN + 2, 1);

  var rowValues = anchorRows.map(function (row) {
    return sheet.getRange(row, OFFICIAL_EXPORT_START_COLUMN, 1, scanWidth).getValues()[0];
  });

  for (var offset = 0; offset < scanWidth; offset++) {
    var allEmpty = rowValues.every(function (values) {
      var v = values[offset];
      return v === "" || v === null || v === undefined;
    });
    if (allEmpty) return OFFICIAL_EXPORT_START_COLUMN + offset;
  }
  return OFFICIAL_EXPORT_START_COLUMN + scanWidth;
}

// Writes one Wafacash record into the next free column of the given sheet
// (either the main "TPE Personne Phisique" tab or a daily tab — both share
// the same A-E label layout and the same F-onward export convention).
// Sheet-agnostic and unlocked: callers are responsible for locking. Throws
// on any failure (missing label, etc.) before writing anything.
function writeOfficialRecordToSheet(sheet, wafacashId, rec) {
  var rowsByLabel = getOfficialFieldRowMap(sheet);
  var fieldValues = buildOfficialFieldValues(rec);

  // Fail before writing anything if this sheet's labels don't match what we
  // expect — a partial export is worse than a clean failure.
  var missingLabels = Object.keys(fieldValues).filter(function (label) {
    return !rowsByLabel[label];
  });
  if (missingLabels.length) {
    throw new Error("Sheet '" + sheet.getName() + "' is missing expected labels: " + missingLabels.join(", "));
  }

  var targetColumn = findNextOfficialExportColumn(sheet, rowsByLabel);

  Object.keys(fieldValues).forEach(function (label) {
    var value = fieldValues[label];
    var forceText = OFFICIAL_EXPORT_TEXT_LABELS.indexOf(label) !== -1;
    rowsByLabel[label].forEach(function (row) {
      var range = sheet.getRange(row, targetColumn);
      if (forceText) {
        range.setNumberFormat("@").setValue("'" + value);
      } else {
        range.setValue(value);
      }
    });
  });

  Logger.log("official export success — wafacash_id=" + wafacashId + " sheet=" + sheet.getName() + " column=" + targetColumn);
}

// Returns today's daily export tab (spreadsheet-timezone "yyyy-MM-dd"),
// creating it if needed by copying only the spec columns (A through the
// column right before OFFICIAL_EXPORT_START_COLUMN — i.e. A-E) from the
// main tab: values, formatting, and column widths. Exported-record columns
// (F onward) on the main tab are never copied. Caller must hold the lock —
// this checks-then-creates and would race without it.
function getOrCreateDailyOfficialSheet(officialSpreadsheet, mainSheet) {
  var timezone = officialSpreadsheet.getSpreadsheetTimeZone();
  var dateKey = Utilities.formatDate(new Date(), timezone, "yyyy-MM-dd");

  var dailySheet = officialSpreadsheet.getSheetByName(dateKey);
  if (dailySheet) return dailySheet;

  dailySheet = officialSpreadsheet.insertSheet(dateKey);

  var specColumnCount = OFFICIAL_EXPORT_START_COLUMN - 1; // columns 1..(F-1) = A-E
  var lastRow = mainSheet.getLastRow();
  if (lastRow > 0 && specColumnCount > 0) {
    var sourceRange = mainSheet.getRange(1, 1, lastRow, specColumnCount);
    var targetRange = dailySheet.getRange(1, 1, lastRow, specColumnCount);

    // Values are copied via getValues()/setValues() rather than
    // Range.copyTo(): copyTo() can silently skip rows hidden by an active
    // filter/FilterView on the source sheet when copying across sheets — it
    // only copies the currently-visible rows, not the full absolute range.
    // That is exactly what caused a live daily-tab creation to drop several
    // spec rows (Type commerçant, Patente, ICE, ...) whenever a filter was
    // active on the main tab, which writeOfficialRecordToSheet's
    // missing-label check then correctly caught as a failed export.
    // getValues()/setValues() always operate on the full underlying grid
    // regardless of filter/hidden-row state, so every spec row is copied
    // every time — and this never reads or modifies the main tab's filter,
    // so the user's filter is left exactly as it was.
    targetRange.setValues(sourceRange.getValues());

    // Formatting is applied as a best-effort secondary step via copyTo(); if
    // an active filter also causes this to only copy formatting from
    // visible rows, that's an acceptable limitation — the labels/values
    // above are already guaranteed complete, and data correctness takes
    // priority over appearance here.
    sourceRange.copyTo(targetRange, SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);

    for (var col = 1; col <= specColumnCount; col++) {
      dailySheet.setColumnWidth(col, mainSheet.getColumnWidth(col));
    }
  }

  return dailySheet;
}

// Exports one Wafacash record to BOTH the main "TPE Personne Phisique" tab
// and today's daily tab. Throws (with a combined "main: ...; daily: ..."
// message) unless both writes succeed — callers must never let this
// propagate into the Wafacash creation response; see the call site in
// handleCreateWafacash, which never fails creation because of this.
function exportWafacashToOfficialSheet(wafacashId, rec) {
  var officialSpreadsheet = SpreadsheetApp.openById(OFFICIAL_SPREADSHEET_ID);
  var mainSheet = officialSpreadsheet.getSheetByName(OFFICIAL_TPE_SHEET_NAME);
  if (!mainSheet) {
    throw new Error("Official sheet tab not found: " + OFFICIAL_TPE_SHEET_NAME);
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var mainError = "";
    var dailyError = "";

    try {
      writeOfficialRecordToSheet(mainSheet, wafacashId, rec);
    } catch (mainErr) {
      mainError = String(mainErr.message || mainErr);
      Logger.log("official export (main) failed — wafacash_id=" + wafacashId + " error=" + mainError);
    }

    try {
      var dailySheet = getOrCreateDailyOfficialSheet(officialSpreadsheet, mainSheet);
      writeOfficialRecordToSheet(dailySheet, wafacashId, rec);
    } catch (dailyErr) {
      dailyError = String(dailyErr.message || dailyErr);
      Logger.log("official export (daily) failed — wafacash_id=" + wafacashId + " error=" + dailyError);
    }

    if (mainError || dailyError) {
      throw new Error(
        "main: " + (mainError || "success") + "; daily: " + (dailyError || "success")
      );
    }
  } finally {
    lock.releaseLock();
  }
}

// Records the outcome of an official-export attempt on the internal
// Wafacash row. Column-safe migration via ensureColumnExists, same pattern
// as every other Wafacash column added so far.
function markOfficialExportResult(sheet, rowNumber, status, errorMessage) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var statusCol = ensureColumnExists(sheet, "official_export_status", "operation_id");
    var exportedAtCol = ensureColumnExists(sheet, "official_exported_at", "official_export_status");
    var errorCol = ensureColumnExists(sheet, "official_export_error", "official_exported_at");
    sheet.getRange(rowNumber, statusCol).setValue(status);
    sheet.getRange(rowNumber, exportedAtCol).setValue(formatDate(new Date()));
    sheet.getRange(rowNumber, errorCol).setValue(errorMessage);
  } finally {
    lock.releaseLock();
  }
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || "").trim());
}

function getUserRole(userId) {
  var spreadsheet = getSpreadsheet();
  var sheet = spreadsheet.getSheetByName(USERS_SHEET_NAME);
  if (!sheet) return "commercial";

  var values = sheet.getDataRange().getValues();
  if (values.length < 2) return "commercial";

  var headers = values[0];
  var rows = values.slice(1);

  var found = rows
    .map(function(row) { return rowToObject(headers, row); })
    .find(function(u) { return String(u.user_id || "").trim() === String(userId || "").trim(); });

  if (!found) return "commercial";
  return String(found.role || "").trim().toLowerCase() === "admin" ? "admin" : "commercial";
}

function getContentType(fileType, extension) {
  if (fileType && fileType !== "application/octet-stream") {
    return fileType;
  }

  const ext = String(extension || "").toLowerCase();

  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".pdf":
      return "application/pdf";
    default:
      return "application/octet-stream";
  }
}

function getExtensionFromName(fileName) {
  const match = String(fileName).match(/\.[^/.]+$/);
  return match ? match[0] : "";
}

function generateClientId() {
  const now = new Date();
  const timestamp = Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyyMMddHHmmss");
  const random = Math.floor(Math.random() * 9000) + 1000;
  return `C${timestamp}${random}`;
}

function generateAgentId() {
  const now = new Date();
  const timestamp = Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyyMMddHHmmss");
  const random = Math.floor(Math.random() * 9000) + 1000;
  return `A${timestamp}${random}`;
}

function generateWafacashId() {
  const now = new Date();
  const timestamp = Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyyMMddHHmmss");
  const random = Math.floor(Math.random() * 9000) + 1000;
  return `WF${timestamp}${random}`;
}

function generateWePayProId() {
  const now = new Date();
  const timestamp = Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyyMMddHHmmss");
  const random = Math.floor(Math.random() * 9000) + 1000;
  return `WPP${timestamp}${random}`;
}

// operation_id ties together the Sheet row, the backup JSON record (success
// or failed), and the Logger.log trail for a single create submission — so a
// specific reported-missing case can be traced end to end. Prefixes: CL
// (client), AG (agent), WF (wafacash), WPP (wepaypro).
function generateOperationId(prefix) {
  const now = new Date();
  const timestamp = Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyyMMddHHmmss");
  const random = Math.floor(Math.random() * 900000) + 100000;
  return prefix + "-" + timestamp + "-" + random;
}

// Generic column-migration helper: no-op if headerName already exists,
// otherwise inserts it right after insertAfterHeaderName (or at the end if
// that header isn't found). Existing rows get a blank value in the new cell.
function ensureColumnExists(sheet, headerName, insertAfterHeaderName) {
  const colMap = getSheetColumnMap(sheet);
  if (colMap[headerName]) return colMap[headerName];

  const insertAt = insertAfterHeaderName && colMap[insertAfterHeaderName]
    ? colMap[insertAfterHeaderName] + 1
    : sheet.getLastColumn() + 1;

  sheet.insertColumnBefore(insertAt);
  sheet.getRange(1, insertAt).setValue(headerName);
  return insertAt;
}

// Logged after every successful sheet write so a reported-missing operation_id
// can be cross-referenced against exactly which spreadsheet/sheet/row it went
// to — this is what makes a future "wrong spreadsheet" incident diagnosable.
function logSheetWrite(operationId, sheet, lastRow, keyLabel, keyValue) {
  Logger.log(
    "operation_id=" + operationId +
    " spreadsheet=" + sheet.getParent().getUrl() +
    " sheet=" + sheet.getName() +
    " lastRow=" + lastRow +
    " " + keyLabel + "=" + keyValue
  );
}

// Commercial enters only the raw value (e.g. "12345"); backend always owns
// the "DOS-" prefix so it can't be spoofed or duplicated by frontend input
// (e.g. a user typing "DOS-12345" still normalizes to a single prefix).
function normalizeDossierNumber(value) {
  var raw = String(value || "").trim();
  raw = raw.replace(/^DOS-?/i, "").trim();
  if (!raw) {
    throw new Error("numero_dossier is required");
  }
  return "DOS-" + raw;
}

function getSheet(sheetName) {
  const spreadsheet = getSpreadsheet();
  const sheet = spreadsheet.getSheetByName(sheetName);

  if (!sheet) {
    throw new Error(`Sheet not found: ${sheetName}`);
  }

  return sheet;
}

function getOrCreateAgentsSheet() {
  const spreadsheet = getSpreadsheet();
  let sheet = spreadsheet.getSheetByName(AGENTS_SHEET_NAME);

  if (!sheet) {
    sheet = spreadsheet.insertSheet(AGENTS_SHEET_NAME);
    sheet.appendRow([
      "created_at",
      "nom",
      "prenom",
      "telephone",
      "email",
      "type_agent",
      "document_photo_url",
      "cin_recto_url",
      "cin_verso_url",
      "local_photo_url",
      "latitude",
      "longitude",
      "localisation_link",
      "created_by_user_id",
      "created_by_username",
      "agent_pdf_url",
      "operation_id",
    ]);
  }

  return sheet;
}

function getOrCreateWafacashSheet() {
  const spreadsheet = getSpreadsheet();
  let sheet = spreadsheet.getSheetByName(WAFACASH_SHEET_NAME);

  if (!sheet) {
    sheet = spreadsheet.insertSheet(WAFACASH_SHEET_NAME);
    sheet.appendRow([
      "created_at",
      "wafacash_id",
      "titre",
      "nom",
      "prenom",
      "cin_number",
      "date_naissance",
      "lieu_naissance",
      "adresse_cin",
      "date_expiration_cin",
      "telephone",
      "operator",
      "ville",
      "adresse",
      "latitude",
      "longitude",
      "localisation_link",
      "cin_recto_url",
      "cin_verso_url",
      "photo_local_url",
      "status",
      "first_recharge",
      "created_by_user_id",
      "created_by_username",
      "operation_id",
    ]);
  }

  return sheet;
}

function getOrCreateWePayProSheet() {
  const spreadsheet = getSpreadsheet();
  let sheet = spreadsheet.getSheetByName(WE_PAY_PRO_SHEET_NAME);

  if (!sheet) {
    sheet = spreadsheet.insertSheet(WE_PAY_PRO_SHEET_NAME);
    sheet.appendRow([
      "created_at",
      "dossier_number",
      "nom",
      "prenom",
      "cin",
      "ville",
      "telephone",
      "operator",
      "cin_recto_url",
      "cin_verso_url",
      "piece_jointe_url",
      "latitude",
      "longitude",
      "localisation_link",
      "created_by_user_id",
      "created_by_username",
      "operation_id",
    ]);
  }

  return sheet;
}

// Adds the "telephone" header to a pre-existing Wafacash sheet that predates
// this field. Inserts the column right after "prenom" so old rows keep all
// their data (shifted right) with a blank telephone cell; no-op if present.
function ensureWafacashTelephoneColumn(sheet) {
  const colMap = getSheetColumnMap(sheet);
  if (colMap.telephone) return colMap.telephone;

  const insertAt = colMap.prenom ? colMap.prenom + 1 : sheet.getLastColumn() + 1;
  sheet.insertColumnBefore(insertAt);
  sheet.getRange(1, insertAt).setValue("telephone");
  return insertAt;
}

// Adds the "photo_local_url" header to a pre-existing Wafacash sheet that
// predates this field. Inserts the column right after "cin_verso_url" so old
// rows keep all their data (shifted right) with a blank photo_local_url cell;
// no-op if present.
function ensureWafacashPhotoLocalColumn(sheet) {
  const colMap = getSheetColumnMap(sheet);
  if (colMap.photo_local_url) return colMap.photo_local_url;

  const insertAt = colMap.cin_verso_url ? colMap.cin_verso_url + 1 : sheet.getLastColumn() + 1;
  sheet.insertColumnBefore(insertAt);
  sheet.getRange(1, insertAt).setValue("photo_local_url");
  return insertAt;
}

function rowToObject(headers, row) {
  const object = {};

  headers.forEach((header, index) => {
    object[String(header).trim()] = row[index];
  });

  return object;
}

function formatDate(value) {
  if (!value) {
    return "";
  }

  if (Object.prototype.toString.call(value) === "[object Date]") {
    return Utilities.formatDate(value, Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm");
  }

  return String(value);
}

function jsonResponse(data) {
  return ContentService
    .createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}