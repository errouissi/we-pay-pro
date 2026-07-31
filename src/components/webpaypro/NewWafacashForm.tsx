import { useEffect, useState } from "react";
import {
  createWafacash,
  createWafacashOfficialDossier,
  fileToBase64,
  type LoggedUser,
} from "./api";
import { FileInput } from "./FileInput";
import { CameraCapture } from "./CameraCapture";
import { AlertMessage } from "./AlertMessage";
import { SuccessModal } from "./SuccessModal";
import { FullScreenLoadingOverlay } from "./FullScreenLoadingOverlay";
import { validateFile, MAX_COMPRESSED_FILE_SIZE_MB } from "./fileValidation";
import { compressImageFile } from "./imageCompression";
import { SECTEUR_ACTIVITE_OPTIONS, SECTEUR_AUTRE } from "./wafacashOptions";
import { extractCinRecto, extractCinVerso, terminateOcrWorker, titreFromSexe } from "./ocr";

// Debugging aid for the "page reloads after taking a CIN photo" report: a
// real in-app unload (navigation, JS-triggered reload) fires pagehide/
// beforeunload, so we drop a marker in sessionStorage there. An OS-level tab
// discard (mobile Chrome reclaiming memory while the native camera app is in
// front) skips those events entirely and just relaunches the page fresh —
// if the marker is NOT found on the next mount, that's what happened, and
// no in-app bug caused it.
const UNLOAD_MARKER_KEY = "wpp_wafacash_unload_marker";

// Safety-net autosave for Step 1's text fields only — never Files. If the
// tab does get discarded/reloaded (see above), the commercial doesn't lose
// everything they typed; they still have to re-take the CIN/local photos.
const DRAFT_KEY = "webpaypro:wafacash:draft";

const DRAFT_FIELDS = [
  "nom",
  "prenom",
  "telephone",
  "adresse",
  "secteurActivite",
  "secteurAutre",
  "operateur",
  "ville",
  "cin",
  "latitude",
  "longitude",
  "localisationLink",
] as const;

type DraftField = (typeof DRAFT_FIELDS)[number];

type Props = { user: LoggedUser };

type FormState = {
  nom: string;
  prenom: string;
  telephone: string;
  adresse: string;
  latitude: number | null;
  longitude: number | null;
  localisationLink: string;
  cinRecto: File | null;
  cinVerso: File | null;
  photoLocal: File | null;
  secteurActivite: string;
  secteurAutre: string;
  operateur: string;
  ville: string;
  cin: string;
};

const empty: FormState = {
  nom: "",
  prenom: "",
  telephone: "",
  adresse: "",
  latitude: null,
  longitude: null,
  localisationLink: "",
  cinRecto: null,
  cinVerso: null,
  photoLocal: null,
  secteurActivite: "",
  secteurAutre: "",
  operateur: "",
  ville: "",
  cin: "",
};

function loadDraft(): Partial<Pick<FormState, DraftField>> {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const draft: Partial<Pick<FormState, DraftField>> = {};
    for (const key of DRAFT_FIELDS) {
      if (key in parsed) {
        (draft as Record<string, unknown>)[key] = parsed[key];
      }
    }
    return draft;
  } catch {
    return {};
  }
}

function saveDraft(draft: Pick<FormState, DraftField>) {
  try {
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // ignore — draft is a safety net only, never required for submission
  }
}

function clearDraft() {
  try {
    sessionStorage.removeItem(DRAFT_KEY);
  } catch {
    // ignore
  }
}

type ReviewState = {
  secteurActivite: string;
  operateur: string;
  ville: string;
  cin: string;
  adresseCommerce: string;
  titre: string;
  dateNaissance: string;
  lieuNaissance: string;
  dateExpiration: string;
  adresse: string;
};

type CreatedRecord = {
  wafacash_id: string;
  operation_id: string;
  cin_recto_url: string;
  cin_verso_url: string;
  photo_local_url: string;
  nom: string;
  prenom: string;
  telephone: string;
  latitude: number;
  longitude: number;
  localisationLink: string;
};

function normalizeMoroccanPhone(value: string) {
  return value.replace(/\s/g, "");
}

function isValidMoroccanPhone(value: string) {
  return /^(05|06|07)\d{8}$/.test(normalizeMoroccanPhone(value));
}

// ---------------------------------------------------------------------------
// Temporary OCR-only test mode (development/testing only)
//
// Lets a developer test CIN OCR quality without filling the full Wafacash
// form each time: two CIN photos in, extracted fields out, nothing sent
// anywhere. Enabled via a URL flag rather than any nav entry, so it's easy
// to find-and-delete later — remove isOcrTestMode, WafacashOcrTestPanel,
// ResultField, and the early-return in NewWafacashForm below to fully
// revert.
//
// Since this app uses hash-based routing (see DashboardLayout's
// hashToView), a query string has to come *before* the hash to survive as
// window.location.search — open:
//   .../?ocrTest=1#wafacash   (or #cache, same view)
// ---------------------------------------------------------------------------
function isOcrTestMode(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return new URLSearchParams(window.location.search).get("ocrTest") === "1";
  } catch {
    return false;
  }
}

function ResultField({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div>
      <p className="text-xs font-medium text-[#00562B]/70">{label}</p>
      <p className="text-sm text-[#003C18]">
        {value ? value : <span className="italic text-[#003C18]/50">{note ?? "—"}</span>}
      </p>
    </div>
  );
}

type OcrTestResult = {
  cin: string;
  titre: string;
  dateNaissance: string;
  lieuNaissance: string;
  dateExpiration: string;
  adresse: string;
  rectoRawText: string;
  versoRawText: string;
};

function WafacashOcrTestPanel() {
  const [cinRecto, setCinRecto] = useState<File | null>(null);
  const [cinVerso, setCinVerso] = useState<File | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<OcrTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      terminateOcrWorker();
    };
  }, []);

  const runTest = async () => {
    if (!cinRecto || !cinVerso) {
      setError("Veuillez fournir les deux photos (CIN Recto et CIN Verso).");
      return;
    }
    setError(null);
    setResult(null);
    setRunning(true);
    try {
      // Same OCR functions used by Step 2 of the real form (runCinOcr above)
      // — no duplicated extraction logic.
      const [recto, verso] = await Promise.all([
        extractCinRecto(cinRecto),
        extractCinVerso(cinVerso),
      ]);
      setResult({
        cin: recto.cin ?? "",
        titre: verso.sexe ? titreFromSexe(verso.sexe) : "",
        dateNaissance: recto.dateNaissance ?? "",
        lieuNaissance: recto.lieuNaissance ?? "",
        dateExpiration: recto.dateExpiration ?? "",
        adresse: verso.adresse ?? "",
        rectoRawText: recto.rawText ?? "",
        versoRawText: verso.rawText ?? "",
      });
    } catch {
      setError("Erreur lors de l'analyse OCR.");
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="rounded-2xl bg-white p-6 shadow-md ring-1 ring-black/5 sm:p-8">
      <div className="mb-6 rounded-lg border-2 border-dashed border-amber-500 bg-amber-50 p-3 text-sm font-semibold text-amber-800">
        Mode test OCR — aucune donnée ne sera envoyée à Google Sheets.
      </div>

      <header className="mb-6 border-b border-[#C8D0C4] pb-4">
        <h2 className="text-2xl font-bold text-[#003C18]">Test OCR — CIN Wafacash</h2>
        <p className="mt-1 text-sm text-[#00562B]/80">
          Prenez ou importez les deux photos de la CIN, puis lancez l'analyse. Rien n'est
          enregistré ni envoyé au backend.
        </p>
      </header>

      <div className="grid gap-5 sm:grid-cols-2">
        <CameraCapture
          label="CIN Recto"
          arabic="صورة البطاقة الوطنية - الوجه الأمامي"
          required
          value={cinRecto}
          onChange={(f, err) => {
            setCinRecto(f);
            if (err) setCaptureError(err);
          }}
        />
        <CameraCapture
          label="CIN Verso"
          arabic="صورة البطاقة الوطنية - الوجه الخلفي"
          required
          value={cinVerso}
          onChange={(f, err) => {
            setCinVerso(f);
            if (err) setCaptureError(err);
          }}
        />
      </div>

      {captureError && (
        <div className="mt-4">
          <AlertMessage type="error">{captureError}</AlertMessage>
        </div>
      )}

      <div className="mt-6 flex justify-end">
        <button
          type="button"
          onClick={runTest}
          disabled={running || !cinRecto || !cinVerso}
          className="rounded-lg bg-[#2F9E32] px-6 py-2.5 text-sm font-semibold text-white shadow-md transition hover:bg-[#00562B] disabled:cursor-not-allowed disabled:opacity-60"
        >
          {running ? "Analyse en cours..." : "Tester OCR"}
        </button>
      </div>

      {error && (
        <div className="mt-4">
          <AlertMessage type="error">{error}</AlertMessage>
        </div>
      )}

      {result && (
        <div className="mt-6 space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <ResultField label="N° CIN" value={result.cin} />
            <ResultField label="Nom" value="" note="Non extrait par l'OCR actuel" />
            <ResultField label="Prénom" value="" note="Non extrait par l'OCR actuel" />
            <ResultField label="Titre" value={result.titre} />
            <ResultField label="Date de naissance" value={result.dateNaissance} />
            <ResultField label="Lieu de naissance" value={result.lieuNaissance} />
            <ResultField label="Date Expiration" value={result.dateExpiration} />
            <ResultField label="Adresse" value={result.adresse} />
          </div>

          <details className="rounded-lg border border-[#C8D0C4] bg-[#C8D0C4]/10 p-3 text-xs text-[#003C18]">
            <summary className="cursor-pointer font-medium">Texte OCR brut (debug)</summary>
            <div className="mt-3 space-y-3">
              <div>
                <p className="font-medium text-[#00562B]">Recto</p>
                <pre className="mt-1 whitespace-pre-wrap break-words text-[#003C18]/80">
                  {result.rectoRawText || "(vide)"}
                </pre>
              </div>
              <div>
                <p className="font-medium text-[#00562B]">Verso</p>
                <pre className="mt-1 whitespace-pre-wrap break-words text-[#003C18]/80">
                  {result.versoRawText || "(vide)"}
                </pre>
              </div>
            </div>
          </details>
        </div>
      )}
    </div>
  );
}

export function NewWafacashForm({ user }: Props) {
  if (isOcrTestMode()) {
    return <WafacashOcrTestPanel />;
  }
  return <NewWafacashFormInner user={user} />;
}

function NewWafacashFormInner({ user }: Props) {
  const [form, setForm] = useState<FormState>(() => ({ ...empty, ...loadDraft() }));
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; msg: string } | null>(null);
  const [showSuccessModal, setShowSuccessModal] = useState(false);
  const [locating, setLocating] = useState(false);
  const [locError, setLocError] = useState(false);

  const [step, setStep] = useState<"form" | "review">("form");
  const [ocrRunning, setOcrRunning] = useState(false);
  const [created, setCreated] = useState<CreatedRecord | null>(null);
  const [review, setReview] = useState<ReviewState | null>(null);
  const [reviewSubmitting, setReviewSubmitting] = useState(false);
  const [reviewFeedback, setReviewFeedback] = useState<{ type: "success" | "error"; msg: string } | null>(
    null,
  );

  useEffect(() => {
    const marker = sessionStorage.getItem(UNLOAD_MARKER_KEY);
    if (marker) {
      console.debug("[Wafacash] mounted after a real in-app unload event:", marker);
      sessionStorage.removeItem(UNLOAD_MARKER_KEY);
    } else {
      console.debug("[Wafacash] mounted (fresh session, no prior unload marker)");
    }

    const onUnload = (e: Event) => {
      sessionStorage.setItem(UNLOAD_MARKER_KEY, `${e.type} @ ${new Date().toISOString()}`);
    };
    window.addEventListener("pagehide", onUnload);
    window.addEventListener("beforeunload", onUnload);
    return () => {
      window.removeEventListener("pagehide", onUnload);
      window.removeEventListener("beforeunload", onUnload);
      terminateOcrWorker();
    };
  }, []);

  useEffect(() => {
    saveDraft({
      nom: form.nom,
      prenom: form.prenom,
      telephone: form.telephone,
      adresse: form.adresse,
      secteurActivite: form.secteurActivite,
      secteurAutre: form.secteurAutre,
      operateur: form.operateur,
      ville: form.ville,
      cin: form.cin,
      latitude: form.latitude,
      longitude: form.longitude,
      localisationLink: form.localisationLink,
    });
  }, [
    form.nom,
    form.prenom,
    form.telephone,
    form.adresse,
    form.secteurActivite,
    form.secteurAutre,
    form.operateur,
    form.ville,
    form.cin,
    form.latitude,
    form.longitude,
    form.localisationLink,
  ]);

  const setField = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  const setReviewField = <K extends keyof ReviewState>(key: K, value: ReviewState[K]) =>
    setReview((r) => (r ? { ...r, [key]: value } : r));

  const getLocation = () => {
    setLocError(false);
    if (!navigator.geolocation) {
      setLocError(true);
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords;
        setForm((f) => ({
          ...f,
          latitude,
          longitude,
          localisationLink: `https://www.google.com/maps?q=${latitude},${longitude}`,
        }));
        setLocating(false);
      },
      () => {
        setLocError(true);
        setLocating(false);
      },
    );
  };

  // OCR no longer runs on file selection — it used to fire immediately after
  // each CIN photo, right around the native-camera memory spike that was
  // implicated in the tab reload/data loss. It now only runs once Step 1 has
  // already saved and Step 2 is open (see runCinOcr, called from submit()).
  // It's assistive-only regardless: any failure just leaves the
  // corresponding Step 2 fields empty for manual entry.
  const runCinOcr = async (cinRectoFile: File, cinVersoFile: File) => {
    setOcrRunning(true);
    const [recto, verso] = await Promise.all([
      extractCinRecto(cinRectoFile),
      extractCinVerso(cinVersoFile),
    ]);
    setReview((r) => {
      if (!r) return r;
      return {
        ...r,
        cin: r.cin || recto.cin || "",
        dateNaissance: r.dateNaissance || recto.dateNaissance || "",
        lieuNaissance: r.lieuNaissance || recto.lieuNaissance || "",
        dateExpiration: r.dateExpiration || recto.dateExpiration || "",
        adresse: r.adresse || verso.adresse || "",
        titre: verso.sexe ? titreFromSexe(verso.sexe) : r.titre,
      };
    });
    setOcrRunning(false);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    if (!isValidMoroccanPhone(form.telephone)) {
      setFeedback({
        type: "error",
        msg: "Veuillez saisir un numéro marocain valide commençant par 05, 06 ou 07.",
      });
      return;
    }
    if (form.latitude == null || form.longitude == null || !form.localisationLink) {
      setFeedback({
        type: "error",
        msg: "Veuillez récupérer la localisation actuelle avant d'envoyer la demande.",
      });
      return;
    }
    if (!form.cinRecto || !form.cinVerso || !form.photoLocal) {
      setFeedback({ type: "error", msg: "Veuillez joindre tous les fichiers requis." });
      return;
    }
    if (!form.secteurActivite || (form.secteurActivite === SECTEUR_AUTRE && !form.secteurAutre.trim())) {
      setFeedback({ type: "error", msg: "Veuillez sélectionner le secteur d'activité." });
      return;
    }
    if (!form.operateur) {
      setFeedback({ type: "error", msg: "Veuillez sélectionner un opérateur." });
      return;
    }
    setSubmitting(true);
    try {
      const [cinRectoFile, cinVersoFile, photoLocalFile] = await Promise.all([
        compressImageFile(form.cinRecto),
        compressImageFile(form.cinVerso),
        compressImageFile(form.photoLocal),
      ]);
      for (const f of [cinRectoFile, cinVersoFile, photoLocalFile]) {
        const msg = validateFile(f, MAX_COMPRESSED_FILE_SIZE_MB);
        if (msg) {
          setFeedback({ type: "error", msg });
          setSubmitting(false);
          return;
        }
      }
      const [cinRecto, cinVerso, photoLocal] = await Promise.all([
        fileToBase64(cinRectoFile),
        fileToBase64(cinVersoFile),
        fileToBase64(photoLocalFile),
      ]);
      const secteurActivite =
        form.secteurActivite === SECTEUR_AUTRE ? form.secteurAutre.trim() : form.secteurActivite;
      const res = await createWafacash(user, {
        nom: form.nom,
        prenom: form.prenom,
        telephone: normalizeMoroccanPhone(form.telephone),
        adresse: form.adresse,
        latitude: form.latitude!,
        longitude: form.longitude!,
        localisationLink: form.localisationLink,
        cinRecto,
        cinVerso,
        photoLocal,
        secteurActivite,
        operateur: form.operateur,
        ville: form.ville,
        cin: form.cin,
      });
      if (res.success) {
        setCreated({
          wafacash_id: res.wafacash_id || "",
          operation_id: res.operation_id || "",
          cin_recto_url: res.cin_recto_url || "",
          cin_verso_url: res.cin_verso_url || "",
          photo_local_url: res.photo_local_url || "",
          nom: form.nom,
          prenom: form.prenom,
          telephone: normalizeMoroccanPhone(form.telephone),
          latitude: form.latitude!,
          longitude: form.longitude!,
          localisationLink: form.localisationLink,
        });
        setReview({
          secteurActivite,
          operateur: form.operateur,
          ville: form.ville,
          cin: form.cin,
          adresseCommerce: form.adresse,
          titre: "Mr",
          dateNaissance: "",
          lieuNaissance: "",
          dateExpiration: "",
          adresse: "",
        });
        setStep("review");
        // Fire-and-forget: Step 1 is already done and saved: this only
        // prefills Step 2's editable fields whenever OCR finishes, and never
        // blocks or delays the transition into Step 2. Deliberately OCRs the
        // original captured (cropped, but not yet upload-compressed) photos
        // rather than cinRectoFile/cinVersoFile — compressImageFile targets
        // a small upload payload (resized, JPEG quality 0.75), which was
        // blurring CIN text enough to hurt OCR accuracy.
        void runCinOcr(form.cinRecto!, form.cinVerso!);
      } else {
        setFeedback({
          type: "error",
          msg: res.message || "Erreur lors de l'envoi. Veuillez réessayer.",
        });
      }
    } catch {
      setFeedback({ type: "error", msg: "Erreur lors de l'envoi. Veuillez réessayer." });
    } finally {
      setSubmitting(false);
    }
  };

  const confirmOfficialDossier = async () => {
    if (!created || !review) return;
    setReviewFeedback(null);
    setReviewSubmitting(true);
    try {
      const res = await createWafacashOfficialDossier(user, {
        wafacash_id: created.wafacash_id,
        operation_id: created.operation_id,
        nom: created.nom,
        prenom: created.prenom,
        telephone: created.telephone,
        secteurActivite: review.secteurActivite,
        operateur: review.operateur,
        ville: review.ville,
        cin: review.cin,
        adresseCommerce: review.adresseCommerce,
        titre: review.titre,
        dateNaissance: review.dateNaissance,
        lieuNaissance: review.lieuNaissance,
        dateExpiration: review.dateExpiration,
        adresse: review.adresse,
        cin_recto_url: created.cin_recto_url,
        cin_verso_url: created.cin_verso_url,
        photo_local_url: created.photo_local_url,
        latitude: created.latitude,
        longitude: created.longitude,
        localisationLink: created.localisationLink,
      });
      if (res.success) {
        finishAll();
      } else {
        setReviewFeedback({ type: "error", msg: res.message || "Erreur lors de l'enregistrement." });
      }
    } catch {
      setReviewFeedback({ type: "error", msg: "Erreur lors de l'enregistrement." });
    } finally {
      setReviewSubmitting(false);
    }
  };

  const finishAll = () => {
    clearDraft();
    setForm(empty);
    setCreated(null);
    setReview(null);
    setReviewFeedback(null);
    setStep("form");
    setShowSuccessModal(true);
  };

  const inputCls =
    "w-full rounded-lg border border-[#C8D0C4] bg-white px-3 py-2.5 text-sm text-[#003C18] outline-none transition focus:border-[#2F9E32] focus:ring-2 focus:ring-[#2F9E32]/30";
  const labelCls = "mb-1 flex flex-col gap-0.5 text-sm font-medium text-[#003C18]";
  const modalLabelCls = "mb-1 block text-sm font-medium text-[#003C18]";

  if (step === "review" && review) {
    return (
      <div className="rounded-2xl bg-white p-6 shadow-md ring-1 ring-black/5 sm:p-8">
        <header className="mb-6 border-b border-[#C8D0C4] pb-4">
          <h2 className="text-2xl font-bold text-[#003C18]">Dossier officiel Wafacash</h2>
          <p className="mt-1 text-sm text-[#00562B]/80">
            Le formulaire Wafacash a été enregistré. Vérifiez et corrigez les informations
            ci-dessous avant de confirmer le dossier officiel.
          </p>
          {ocrRunning && (
            <p className="mt-2 text-xs text-[#00562B]/70">
              Analyse des documents CIN en cours... les champs seront pré-remplis dès que possible.
            </p>
          )}
        </header>

        <div className="grid gap-5 sm:grid-cols-2">
          <div>
            <label className={modalLabelCls}>Secteur Activité</label>
            <input
              type="text"
              value={review.secteurActivite}
              onChange={(e) => setReviewField("secteurActivite", e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label className={modalLabelCls}>Operateur</label>
            <input
              type="text"
              value={review.operateur}
              onChange={(e) => setReviewField("operateur", e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label className={modalLabelCls}>Ville</label>
            <input
              type="text"
              value={review.ville}
              onChange={(e) => setReviewField("ville", e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label className={modalLabelCls}>N° CIN</label>
            <input
              type="text"
              value={review.cin}
              onChange={(e) => setReviewField("cin", e.target.value)}
              className={inputCls}
            />
          </div>
          <div className="sm:col-span-2">
            <label className={modalLabelCls}>Adresse du commerce</label>
            <input
              type="text"
              value={review.adresseCommerce}
              onChange={(e) => setReviewField("adresseCommerce", e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label className={modalLabelCls}>Titre</label>
            <select
              value={review.titre}
              onChange={(e) => setReviewField("titre", e.target.value)}
              className={inputCls}
            >
              <option value="Mr">Mr</option>
              <option value="Ms">Ms</option>
            </select>
          </div>
          <div>
            <label className={modalLabelCls}>Date de naissance</label>
            <input
              type="text"
              placeholder="jj/mm/aaaa"
              value={review.dateNaissance}
              onChange={(e) => setReviewField("dateNaissance", e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label className={modalLabelCls}>Lieu de naissance</label>
            <input
              type="text"
              value={review.lieuNaissance}
              onChange={(e) => setReviewField("lieuNaissance", e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label className={modalLabelCls}>Date Expiration</label>
            <input
              type="text"
              placeholder="jj/mm/aaaa"
              value={review.dateExpiration}
              onChange={(e) => setReviewField("dateExpiration", e.target.value)}
              className={inputCls}
            />
          </div>
          <div className="sm:col-span-2">
            <label className={modalLabelCls}>Adresse</label>
            <input
              type="text"
              value={review.adresse}
              onChange={(e) => setReviewField("adresse", e.target.value)}
              className={inputCls}
            />
          </div>
        </div>

        {reviewFeedback && (
          <div className="mt-5">
            <AlertMessage type={reviewFeedback.type}>{reviewFeedback.msg}</AlertMessage>
          </div>
        )}

        <div className="mt-6 flex flex-wrap justify-end gap-3">
          <button
            type="button"
            onClick={finishAll}
            className="rounded-lg border border-[#C8D0C4] px-5 py-2.5 text-sm font-medium text-[#003C18] transition hover:bg-[#C8D0C4]/30"
          >
            Ignorer pour l'instant
          </button>
          <button
            type="button"
            onClick={confirmOfficialDossier}
            disabled={reviewSubmitting}
            className="rounded-lg bg-[#2F9E32] px-6 py-2.5 text-sm font-semibold text-white shadow-md transition hover:bg-[#00562B] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {reviewSubmitting ? "Enregistrement..." : "Confirmer le dossier officiel"}
          </button>
        </div>

        <FullScreenLoadingOverlay
          isVisible={reviewSubmitting}
          title="Enregistrement du dossier officiel..."
          message="Veuillez patienter quelques secondes."
        />
      </div>
    );
  }

  return (
    <div className="rounded-2xl bg-white p-6 shadow-md ring-1 ring-black/5 sm:p-8">
      <header className="mb-6 border-b border-[#C8D0C4] pb-4">
        <h2 className="text-2xl font-bold text-[#003C18]">Wafacash</h2>
        <p className="mt-1 text-sm text-[#00562B]/80">
          Veuillez remplir toutes les informations et joindre les documents demandés.
        </p>
      </header>

      <form onSubmit={submit} className="space-y-5">
        <div className="grid gap-5 sm:grid-cols-2">
          <div>
            <label className={labelCls}>
              <span>Nom <span className="text-[#2F9E32]">*</span></span>
              <span dir="rtl" className="text-xs font-normal text-[#00562B]/70">الاسم العائلي</span>
            </label>
            <input
              type="text"
              required
              value={form.nom}
              onChange={(e) => setField("nom", e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label className={labelCls}>
              <span>Prénom <span className="text-[#2F9E32]">*</span></span>
              <span dir="rtl" className="text-xs font-normal text-[#00562B]/70">الاسم الشخصي</span>
            </label>
            <input
              type="text"
              required
              value={form.prenom}
              onChange={(e) => setField("prenom", e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label className={labelCls}>
              <span>Téléphone <span className="text-[#2F9E32]">*</span></span>
              <span dir="rtl" className="text-xs font-normal text-[#00562B]/70">رقم الهاتف</span>
            </label>
            <input
              type="tel"
              required
              inputMode="tel"
              autoComplete="tel"
              placeholder="06 12 34 56 78"
              value={form.telephone}
              onChange={(e) => setField("telephone", e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label className={labelCls}>
              <span>Secteur Activité <span className="text-[#2F9E32]">*</span></span>
              <span dir="rtl" className="text-xs font-normal text-[#00562B]/70">قطاع النشاط</span>
            </label>
            <select
              required
              value={form.secteurActivite}
              onChange={(e) => setField("secteurActivite", e.target.value)}
              className={inputCls}
            >
              <option value="" disabled>Sélectionner un secteur</option>
              {SECTEUR_ACTIVITE_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>{opt}</option>
              ))}
              <option value={SECTEUR_AUTRE}>{SECTEUR_AUTRE}</option>
            </select>
            {form.secteurActivite === SECTEUR_AUTRE && (
              <input
                type="text"
                required
                placeholder="Précisez le secteur"
                value={form.secteurAutre}
                onChange={(e) => setField("secteurAutre", e.target.value)}
                className={`${inputCls} mt-2`}
              />
            )}
          </div>
          <div>
            <label className={labelCls}>
              <span>Operateur <span className="text-[#2F9E32]">*</span></span>
              <span dir="rtl" className="text-xs font-normal text-[#00562B]/70">المشغل</span>
            </label>
            <select
              required
              value={form.operateur}
              onChange={(e) => setField("operateur", e.target.value)}
              className={inputCls}
            >
              <option value="" disabled>Sélectionner un opérateur</option>
              <option value="IAM">IAM</option>
              <option value="INWI">INWI</option>
              <option value="ORANGE">ORANGE</option>
            </select>
          </div>
          <div>
            <label className={labelCls}>
              <span>Ville</span>
              <span dir="rtl" className="text-xs font-normal text-[#00562B]/70">المدينة</span>
            </label>
            <input
              type="text"
              value={form.ville}
              onChange={(e) => setField("ville", e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label className={labelCls}>
              <span>N° CIN</span>
              <span dir="rtl" className="text-xs font-normal text-[#00562B]/70">رقم البطاقة الوطنية</span>
            </label>
            <input
              type="text"
              value={form.cin}
              onChange={(e) => setField("cin", e.target.value)}
              className={inputCls}
            />
          </div>
          <div className="sm:col-span-2">
            <label className={labelCls}>
              <span>Adresse du commerce <span className="text-[#2F9E32]">*</span></span>
              <span dir="rtl" className="text-xs font-normal text-[#00562B]/70">عنوان المحل</span>
            </label>
            <input
              type="text"
              required
              value={form.adresse}
              onChange={(e) => setField("adresse", e.target.value)}
              className={inputCls}
            />
          </div>
        </div>

        <div className="rounded-xl bg-[#C8D0C4]/20 p-4 ring-1 ring-[#C8D0C4]">
          <label className={labelCls}>
            <span>Localisation actuelle <span className="text-[#2F9E32]">*</span></span>
            <span dir="rtl" className="text-xs font-normal text-[#00562B]/70">الموقع الحالي</span>
          </label>
          <button
            type="button"
            onClick={getLocation}
            disabled={locating}
            className="mt-2 rounded-lg border border-[#2F9E32] bg-white px-4 py-2 text-sm font-semibold text-[#00562B] transition hover:bg-[#2F9E32] hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
          >
            {locating ? "Récupération..." : "Obtenir ma localisation"}
          </button>
          {form.localisationLink && (
            <div className="mt-3 text-sm text-[#00562B]">
              <p className="font-medium">Localisation récupérée avec succès.</p>
              <p className="mt-1 text-xs text-[#003C18]/80">
                {form.latitude}, {form.longitude} —{" "}
                <a
                  href={form.localisationLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-medium text-[#2F9E32] underline"
                >
                  Voir sur Google Maps
                </a>
              </p>
            </div>
          )}
          {locError && (
            <p className="mt-3 text-sm text-red-600">
              Impossible de récupérer la localisation. Veuillez autoriser l'accès à votre position.
            </p>
          )}
        </div>

        <div className="rounded-xl bg-[#C8D0C4]/20 p-4 ring-1 ring-[#C8D0C4]">
          <p className="mb-4 text-xs text-[#003C18]/80">
            CIN Recto/Verso : caméra intégrée à l'application (pas d'appareil photo natif). Photo du
            local : formats image ou PDF, compressée automatiquement avant l'envoi.
          </p>
          <div className="grid gap-5 sm:grid-cols-2">
            <CameraCapture
              label="CIN Recto"
              arabic="صورة البطاقة الوطنية - الوجه الأمامي"
              required
              value={form.cinRecto}
              onChange={(f) => setField("cinRecto", f)}
            />
            <CameraCapture
              label="CIN Verso"
              arabic="صورة البطاقة الوطنية - الوجه الخلفي"
              required
              value={form.cinVerso}
              onChange={(f) => setField("cinVerso", f)}
            />
            <FileInput
              label="Photo du local / magasin"
              arabic="صورة المحل / المتجر"
              name="photoLocal"
              required
              value={form.photoLocal}
              onChange={(f) => setField("photoLocal", f)}
            />
          </div>
        </div>

        {feedback && <AlertMessage type={feedback.type}>{feedback.msg}</AlertMessage>}

        <div className="flex justify-end pt-2">
          <button
            type="submit"
            disabled={submitting}
            className="rounded-lg bg-[#2F9E32] px-6 py-2.5 text-sm font-semibold text-white shadow-md transition hover:bg-[#00562B] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting ? "Envoi en cours..." : "Enregistrer"}
          </button>
        </div>
      </form>

      <FullScreenLoadingOverlay
        isVisible={submitting}
        title="Téléchargement des documents..."
        message="Compression et envoi des images en cours. Veuillez patienter quelques secondes."
      />

      <SuccessModal
        isOpen={showSuccessModal}
        onClose={() => setShowSuccessModal(false)}
        title="Enregistré"
        message="Le formulaire Wafacash a été enregistré avec succès."
      />
    </div>
  );
}
