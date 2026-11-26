// Réglages de l'appli — à modifier ici, sans toucher au reste.
window.APP_CONFIG = {
  // Adresse du relais Google (Apps Script) : à coller après le déploiement (voir LISEZ-MOI.md, étape 3).
  // Tant qu'elle est vide, l'appli fonctionne en local sur le téléphone, sans envoi vers le Drive.
  SCRIPT_URL: "https://script.google.com/macros/s/AKfycbzlq4znc_QQaAbSHHUAr-YSIKxaAcvFR9r482_GpeAYhLDgmllR8Jj_UKZHTkgfT-nYpg/exec",

  // Lots proposés à la connexion (on peut aussi taper un autre lot à la main).
  LOTS: ["FETE-1"],

  // Clients / origines proposés dans la liste (champ facultatif). Code | libellé.
  // Laissé vide volontairement : ce dépôt est PUBLIC, aucun nom de client, de fournisseur ou de marque ne doit y figurer.
  // Le champ « Client / origine » reste en saisie libre.
  CLIENTS: [],

  MAX_PHOTOS: 5,        // photos par article (face, dos, code-barres, détail...)
  PHOTO_MAX_SIDE: 1600, // taille max d'une photo en pixels (plus grand côté)
  PHOTO_QUALITY: 0.72   // qualité JPEG (0 à 1)
};
