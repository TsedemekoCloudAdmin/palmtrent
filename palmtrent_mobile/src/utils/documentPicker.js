// Picks a PDF (or an image saved as a file) from the device for upload as
// evidence or a document. Photos taken in the app still use expo-image-picker.
import { Platform } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';

export const DOCUMENT_MIME_TYPES = ['application/pdf', 'image/jpeg', 'image/png'];
export const DEFAULT_MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;

export const isPdfFile = (file) => (
  String(file?.mimeType || file?.type || '').includes('pdf') ||
  /\.pdf$/i.test(file?.fileName || file?.name || file?.uri || '')
);

// Returns { uri, fileName, mimeType, size }, or null when the user cancels.
export async function pickDocument({ maxBytes = DEFAULT_MAX_DOCUMENT_BYTES } = {}) {
  const result = await DocumentPicker.getDocumentAsync({
    type: DOCUMENT_MIME_TYPES,
    copyToCacheDirectory: true,
    multiple: false
  });
  if (result.canceled || !result.assets?.length) return null;

  const asset = result.assets[0];
  const mimeType = asset.mimeType || (/\.pdf$/i.test(asset.name || '') ? 'application/pdf' : '');
  if (!DOCUMENT_MIME_TYPES.includes(mimeType)) {
    throw new Error('Choose a PDF, JPG or PNG file.');
  }
  if (asset.size && asset.size > maxBytes) {
    throw new Error(`That file is larger than ${Math.round(maxBytes / (1024 * 1024))} MB. Choose a smaller file.`);
  }
  return {
    uri: asset.uri,
    fileName: asset.name || `document-${Date.now()}.pdf`,
    mimeType,
    size: asset.size
  };
}

// Android alerts show at most three buttons, so the cancel option is dropped
// there and the alert is dismissed by tapping outside it instead.
export const withCancelOption = (buttons) => (
  Platform.OS === 'android' ? buttons : [...buttons, { text: 'Cancel', style: 'cancel' }]
);
