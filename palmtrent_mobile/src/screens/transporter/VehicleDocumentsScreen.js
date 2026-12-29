import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  StatusBar,
  Alert,
  ActivityIndicator,
  Linking,
  Modal,
  TextInput,
  Platform
} from 'react-native';
import DateTimePicker from '@react-native-community/datetimepicker';
import { SafeAreaView } from 'react-native-safe-area-context';
import MaterialIcons from 'react-native-vector-icons/MaterialIcons';
import * as ImagePicker from 'expo-image-picker';
import apiService from '../../services/apiService';

// Mandatory documents first; an admin cannot approve the vehicle until each is uploaded.
// The registration book does not expire, so its expiry date is optional.
const DOC_TYPES = [
  { id: 'registration', label: 'Registration Book (Blue Book)', icon: 'menu-book', hint: 'Owner name and vehicle details must match', required: true, expiryOptional: true },
  { id: 'license', label: 'ZINARA License', icon: 'badge', hint: 'Current annual road service license', required: true },
  { id: 'roadworthy', label: 'VID Certificate', icon: 'verified-user', hint: 'Current VID roadworthiness certificate', required: true },
  { id: 'insurance', label: 'Insurance Certificate', icon: 'security', hint: 'At least third-party liability, covering commercial use', required: true, askProvider: true },
  { id: 'permit', label: 'Operating Permit', icon: 'article', hint: 'Route or operating permit (optional)' }
];

// Front, back, both sides and the cargo area are required; photos are refreshed every 6 months
const PHOTO_TYPES = [
  { key: 'front', label: 'Front', aliases: ['front'] },
  { key: 'back', label: 'Back', aliases: ['back', 'rear'] },
  { key: 'leftSide', label: 'Left side', aliases: ['leftSide', 'left'] },
  { key: 'rightSide', label: 'Right side', aliases: ['rightSide', 'right'] },
  { key: 'cargoArea', label: 'Cargo area', aliases: ['cargoArea', 'cargo'] },
  { key: 'interior', label: 'Interior (optional)', aliases: ['interior'], optional: true }
];

const VehicleDocumentsScreen = ({ navigation, route }) => {
  const vehicleId = route.params?.vehicleId;
  const [vehicle, setVehicle] = useState(null);
  const [loading, setLoading] = useState(true);
  const [uploadingType, setUploadingType] = useState(null);
  // Number and expiry are captured before the photo so expired documents block the vehicle
  const [pendingDoc, setPendingDoc] = useState(null);
  const [docNumber, setDocNumber] = useState('');
  const [docProvider, setDocProvider] = useState('');
  const [expiryDate, setExpiryDate] = useState(null);
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [uploadingPhoto, setUploadingPhoto] = useState(null);

  const loadVehicle = useCallback(async () => {
    if (!vehicleId) { setLoading(false); return; }
    try {
      setLoading(true);
      const response = await apiService.getVehicle(vehicleId);
      setVehicle(response.data || null);
    } catch (error) {
      console.error('Load vehicle documents error:', error);
    } finally {
      setLoading(false);
    }
  }, [vehicleId]);

  useEffect(() => { loadVehicle(); }, [loadVehicle]);

  const existingDoc = (docType) => {
    const docs = vehicle?.documents || {};
    if (docType === 'registration') return docs.registration?.document ? docs.registration : null;
    if (docType === 'insurance') {
      const insurance = vehicle?.insurance || {};
      return insurance.document ? { document: insurance.document, number: insurance.policyNumber, expiryDate: insurance.expiryDate } : null;
    }
    if (docType === 'license') return docs.license?.document ? docs.license : null;
    if (docType === 'roadworthy') return docs.roadworthyCertificate?.document ? docs.roadworthyCertificate : null;
    if (docType === 'permit') return (docs.permits || []).filter(p => p.document);
    return null;
  };

  const pickAndUpload = async (docType, fromCamera, details) => {
    try {
      const perm = fromCamera
        ? await ImagePicker.requestCameraPermissionsAsync()
        : await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (perm.status !== 'granted') {
        Alert.alert('Permission required', 'Please allow access to capture or select the document.');
        return;
      }
      const result = fromCamera
        ? await ImagePicker.launchCameraAsync({ quality: 0.7 })
        : await ImagePicker.launchImageLibraryAsync({ quality: 0.7 });
      if (result.canceled || !result.assets?.length) return;

      const asset = result.assets[0];
      setUploadingType(docType.id);
      const fileName = asset.fileName || `${docType.id}-${Date.now()}.jpg`;
      const uploadRes = await apiService.uploadFile(asset.uri, fileName, asset.mimeType || 'image/jpeg');
      const url = uploadRes.data?.url || uploadRes.data?.path;
      if (!url) throw new Error('Upload did not return a file URL.');

      await apiService.addVehicleDocument(vehicleId, {
        docType: docType.id,
        url,
        number: details.number || undefined,
        provider: details.provider || undefined,
        expiryDate: details.expiryDate ? details.expiryDate.toISOString() : undefined
      });
      await loadVehicle();
      Alert.alert('Uploaded', `${docType.label} attached. Your vehicle will be reviewed for verification.`);
    } catch (error) {
      Alert.alert('Upload failed', error.message || 'Unable to upload the document.');
    } finally {
      setUploadingType(null);
    }
  };

  const chooseSource = (docType) => {
    setDocNumber('');
    setDocProvider('');
    setExpiryDate(null);
    setShowDatePicker(false);
    setPendingDoc(docType);
  };

  const uploadPending = (fromCamera) => {
    const docType = pendingDoc;
    const details = { number: docNumber.trim(), provider: docProvider.trim(), expiryDate };
    setPendingDoc(null);
    pickAndUpload(docType, fromCamera, details);
  };

  const existingPhoto = (photoType) => (vehicle?.photos || [])
    .find(photo => photo?.url && photoType.aliases.includes(photo.type));

  const takeVehiclePhoto = async (photoType) => {
    try {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (perm.status !== 'granted') {
        Alert.alert('Permission required', 'Please allow camera access to photograph the vehicle.');
        return;
      }
      const result = await ImagePicker.launchCameraAsync({ quality: 0.7 });
      if (result.canceled || !result.assets?.length) return;

      setUploadingPhoto(photoType.key);
      const response = await apiService.uploadVehiclePhoto(vehicleId, result.assets[0].uri, photoType.key);
      if (!response.success) throw new Error(response.message || 'Could not upload the photo.');
      await loadVehicle();
    } catch (error) {
      Alert.alert('Upload failed', error.message || 'Unable to upload the photo.');
    } finally {
      setUploadingPhoto(null);
    }
  };

  // Expiry is mandatory except for documents that never expire (registration book)
  const canUploadPending = Boolean(pendingDoc && (expiryDate || pendingDoc.expiryOptional));

  const onExpiryChange = (event, date) => {
    if (Platform.OS === 'android') setShowDatePicker(false);
    if (event?.type !== 'dismissed' && date) setExpiryDate(date);
  };

  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);

  const renderExisting = (docType) => {
    const existing = existingDoc(docType.id);
    const list = Array.isArray(existing) ? existing : (existing ? [existing] : []);
    return list.map((doc, index) => (
      <TouchableOpacity key={index} style={styles.docRow} onPress={() => doc.document && Linking.openURL(doc.document)}>
        <MaterialIcons name="description" size={18} color="#16a34a" />
        <Text style={styles.docRowText} numberOfLines={1}>
          {doc.number ? `#${doc.number}` : 'Uploaded'}
          {doc.expiryDate ? ` • exp ${new Date(doc.expiryDate).toLocaleDateString()}` : ''}
        </Text>
        <MaterialIcons name="open-in-new" size={16} color="#6b7280" />
      </TouchableOpacity>
    ));
  };

  return (
    <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
      <View style={styles.header}>
        <TouchableOpacity style={styles.backButton} onPress={() => navigation.goBack()}>
          <MaterialIcons name="arrow-back" size={24} color="white" />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Vehicle Documents</Text>
        <View style={{ width: 24 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.intro}>
          Upload your vehicle's verification documents and photos. Items marked * are
          required: an admin reviews them before the vehicle can be assigned to jobs.
        </Text>

        {vehicle?.verification?.status === 'rejected' && vehicle.verification.rejectionReason ? (
          <View style={styles.rejectedBanner}>
            <MaterialIcons name="error-outline" size={18} color="#b91c1c" />
            <Text style={styles.rejectedText}>Not approved: {vehicle.verification.rejectionReason}</Text>
          </View>
        ) : null}

        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <MaterialIcons name="photo-camera" size={22} color="#0C2D48" />
            <View style={styles.cardHeaderText}>
              <Text style={styles.cardTitle}>Vehicle Photos *</Text>
              <Text style={styles.cardHint}>Licence plate visible; note any existing damage. Update every 6 months.</Text>
            </View>
          </View>
          <View style={styles.photoGrid}>
            {PHOTO_TYPES.map((photoType) => {
              const photo = existingPhoto(photoType);
              const isUploading = uploadingPhoto === photoType.key;
              return (
                <TouchableOpacity
                  key={photoType.key}
                  style={[styles.photoTile, photo && styles.photoTileDone]}
                  onPress={() => takeVehiclePhoto(photoType)}
                  disabled={Boolean(uploadingPhoto) || !vehicleId}
                >
                  {isUploading ? (
                    <ActivityIndicator size="small" color="#0C2D48" />
                  ) : photo ? (
                    <MaterialIcons name="check-circle" size={24} color="#16a34a" />
                  ) : (
                    <MaterialIcons name="add-a-photo" size={24} color="#6b7280" />
                  )}
                  <Text style={styles.photoLabel}>{photoType.label}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>

        {DOC_TYPES.map((docType) => {
          const isUploading = uploadingType === docType.id;
          const existing = existingDoc(docType.id);
          const hasAny = Array.isArray(existing) ? existing.length : Boolean(existing);
          return (
            <View key={docType.id} style={styles.card}>
              <View style={styles.cardHeader}>
                <MaterialIcons name={docType.icon} size={22} color="#0C2D48" />
                <View style={styles.cardHeaderText}>
                  <Text style={styles.cardTitle}>{docType.label}{docType.required ? ' *' : ''}</Text>
                  <Text style={styles.cardHint}>{docType.hint}</Text>
                </View>
              </View>

              {renderExisting(docType)}

              <TouchableOpacity
                style={styles.uploadButton}
                onPress={() => chooseSource(docType)}
                disabled={isUploading || !vehicleId}
              >
                {isUploading ? (
                  <ActivityIndicator size="small" color="#0C2D48" />
                ) : (
                  <>
                    <MaterialIcons name="upload-file" size={18} color="#0C2D48" />
                    <Text style={styles.uploadButtonText}>
                      {hasAny ? 'Replace / add' : `Upload ${docType.label}`}
                    </Text>
                  </>
                )}
              </TouchableOpacity>
            </View>
          );
        })}

        {loading && (
          <View style={styles.loadingRow}>
            <ActivityIndicator size="small" color="#0C2D48" />
            <Text style={styles.loadingText}>Loading…</Text>
          </View>
        )}
      </ScrollView>

      <Modal visible={Boolean(pendingDoc)} transparent animationType="slide" onRequestClose={() => setPendingDoc(null)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.cardTitle}>{pendingDoc?.label}</Text>
            <Text style={styles.cardHint}>Enter the details printed on the document.</Text>

            <Text style={styles.fieldLabel}>{pendingDoc?.askProvider ? 'Policy number' : 'Document number'}</Text>
            <TextInput
              style={styles.input}
              value={docNumber}
              onChangeText={setDocNumber}
              placeholder="e.g. AB123456"
              autoCapitalize="characters"
            />

            {pendingDoc?.askProvider && (
              <>
                <Text style={styles.fieldLabel}>Insurer</Text>
                <TextInput
                  style={styles.input}
                  value={docProvider}
                  onChangeText={setDocProvider}
                  placeholder="e.g. Old Mutual"
                />
              </>
            )}

            <Text style={styles.fieldLabel}>{pendingDoc?.expiryOptional ? 'Expiry date (if any)' : 'Expiry date *'}</Text>
            <TouchableOpacity style={styles.input} onPress={() => setShowDatePicker(true)}>
              <Text style={expiryDate ? styles.inputText : styles.placeholderText}>
                {expiryDate ? expiryDate.toLocaleDateString() : 'Select expiry date'}
              </Text>
            </TouchableOpacity>
            {showDatePicker && (
              <DateTimePicker
                value={expiryDate || tomorrow}
                mode="date"
                minimumDate={tomorrow}
                display={Platform.OS === 'ios' ? 'spinner' : 'default'}
                onChange={onExpiryChange}
              />
            )}

            <View style={styles.modalActions}>
              <TouchableOpacity style={[styles.uploadButton, styles.modalAction, !canUploadPending && styles.disabled]} disabled={!canUploadPending} onPress={() => uploadPending(true)}>
                <MaterialIcons name="photo-camera" size={18} color="#0C2D48" />
                <Text style={styles.uploadButtonText}>Take Photo</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.uploadButton, styles.modalAction, !canUploadPending && styles.disabled]} disabled={!canUploadPending} onPress={() => uploadPending(false)}>
                <MaterialIcons name="photo-library" size={18} color="#0C2D48" />
                <Text style={styles.uploadButtonText}>Gallery</Text>
              </TouchableOpacity>
            </View>
            <TouchableOpacity onPress={() => setPendingDoc(null)}>
              <Text style={styles.cancelText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f9fafb' },
  header: {
    backgroundColor: '#0C2D48',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 16,
  },
  backButton: { padding: 4 },
  headerTitle: { color: 'white', fontSize: 18, fontWeight: '700' },
  content: { padding: 16, gap: 16 },
  intro: { color: '#6b7280', fontSize: 14, lineHeight: 20 },
  card: {
    backgroundColor: 'white',
    borderRadius: 12,
    padding: 16,
    borderWidth: 1,
    borderColor: '#e5e7eb',
    gap: 12,
  },
  cardHeader: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  cardHeaderText: { flex: 1 },
  cardTitle: { fontSize: 16, fontWeight: '600', color: '#111827' },
  cardHint: { fontSize: 12, color: '#6b7280', marginTop: 2 },
  docRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#f0fdf4',
    borderRadius: 8,
    padding: 10,
  },
  docRowText: { flex: 1, fontSize: 13, color: '#166534' },
  uploadButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    borderWidth: 1,
    borderColor: '#0C2D48',
    borderStyle: 'dashed',
    borderRadius: 8,
    paddingVertical: 12,
  },
  uploadButtonText: { color: '#0C2D48', fontWeight: '600', fontSize: 14 },
  loadingRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 12 },
  loadingText: { color: '#6b7280', fontSize: 13 },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'flex-end' },
  modalCard: { backgroundColor: 'white', borderTopLeftRadius: 16, borderTopRightRadius: 16, padding: 20, gap: 10 },
  fieldLabel: { fontSize: 13, fontWeight: '600', color: '#374151', marginTop: 4 },
  input: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 12, fontSize: 14, color: '#111827' },
  inputText: { fontSize: 14, color: '#111827' },
  placeholderText: { fontSize: 14, color: '#9ca3af' },
  modalActions: { flexDirection: 'row', gap: 12, marginTop: 8 },
  modalAction: { flex: 1 },
  disabled: { opacity: 0.4 },
  cancelText: { textAlign: 'center', color: '#6b7280', paddingVertical: 8, fontSize: 14 },
  rejectedBanner: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#fef2f2', borderRadius: 8, padding: 12 },
  rejectedText: { flex: 1, color: '#b91c1c', fontSize: 13 },
  photoGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  photoTile: {
    width: '31%',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderStyle: 'dashed',
    borderRadius: 8,
  },
  photoTileDone: { borderStyle: 'solid', borderColor: '#16a34a', backgroundColor: '#f0fdf4' },
  photoLabel: { fontSize: 12, color: '#374151', textAlign: 'center' },
});

export default VehicleDocumentsScreen;
