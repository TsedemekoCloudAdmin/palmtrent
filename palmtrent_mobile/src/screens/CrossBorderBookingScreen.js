// screens/CrossBorderBookingScreen.js
import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
  StatusBar,
  StyleSheet,
  Switch,
  ActivityIndicator,
  Alert
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import MaterialIcons from 'react-native-vector-icons/MaterialIcons';
import * as ImagePicker from 'expo-image-picker';
import apiService from '../services/apiService';
import { pickDocument, isPdfFile, withCancelOption } from '../utils/documentPicker';

// Same key the backend derives (crossBorderController.documentKey): the
// document's `key`, else its camel-cased name. Uploads use it as their type.
const LEGACY_DOCUMENT_KEYS = { certificateOfOrigin: 'certificateOrigin' };
const documentKey = (doc) => {
  if (doc?.key) return doc.key;
  const words = String(doc?.name || '').replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  const key = words.map((word, index) => index === 0
    ? word.toLowerCase()
    : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join('');
  return LEGACY_DOCUMENT_KEYS[key] || key;
};

const CrossBorderBookingScreen = ({ navigation, route, onNavigate, bookingData, updateBookingData }) => {
  // Support both navigation patterns
  const navigateTo = (screen, params = {}) => {
    if (onNavigate) {
      onNavigate(screen, params);
    } else if (navigation) {
      const screenMap = {
        'create-booking': 'CreateBooking',
        'booking-review': 'BookingReview',
      };
      navigation.navigate(screenMap[screen] || screen, params);
    }
  };
  const [loading, setLoading] = useState(true);
  const [calculatingPrice, setCalculatingPrice] = useState(false);
  const [countries, setCountries] = useState([]);
  const [selectedCountry, setSelectedCountry] = useState(null);
  const [borderPosts, setBorderPosts] = useState([]);
  const [borderInfo, setBorderInfo] = useState(null);
  // { [documentKey]: { confirmed, file } } - file is a picked image, uploaded
  // to the booking once it has been created (BookingReviewScreen)
  const [documents, setDocuments] = useState({});
  // Admin setting: pickup waits until every required document is uploaded
  const [uploadsBlockPickup, setUploadsBlockPickup] = useState(false);
  const [declaration, setDeclaration] = useState({
    hsCode: bookingData?.crossBorderDetails?.cargoDeclaration?.hsCode || '',
    description: bookingData?.crossBorderDetails?.cargoDeclaration?.description || bookingData?.cargoType || '',
    countryOfOrigin: bookingData?.crossBorderDetails?.cargoDeclaration?.countryOfOrigin || 'Zimbabwe',
    intendedUse: bookingData?.crossBorderDetails?.cargoDeclaration?.intendedUse || '',
    dangerousGoods: Boolean(bookingData?.crossBorderDetails?.cargoDeclaration?.dangerousGoods)
  });
  const [preferences, setPreferences] = useState({
    preferredCrossingTime: bookingData?.crossBorderDetails?.preferences?.preferredCrossingTime || '',
    customsBroker: bookingData?.crossBorderDetails?.preferences?.customsBroker || ''
  });
  const [pricing, setPricing] = useState(null);
  const [error, setError] = useState(null);

  // Fetch destinations on mount
  useEffect(() => {
    fetchDestinations();
  }, []);

  // Fetch border info and calculate price when country selected
  useEffect(() => {
    if (selectedCountry) {
      fetchBorderInfo(selectedCountry.countryCode);
      calculatePrice(selectedCountry.countryCode);
      initializeDocuments(selectedCountry);
    }
  }, [selectedCountry]);

  const fetchDestinations = async () => {
    try {
      setLoading(true);
      setError(null);
      const response = await apiService.get('/cross-border/destinations');

      if (response.success) {
        setCountries(response.data);
        setUploadsBlockPickup(response.documentsRequiredBeforePickup === true);
      }
    } catch (err) {
      console.error('Error fetching destinations:', err);
      setError('Failed to load destinations. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const fetchBorderInfo = async (countryCode) => {
    setBorderPosts([]);
    setBorderInfo(null);
    try {
      const response = await apiService.get(`/cross-border/border-posts/${countryCode}`);

      if (response.success) {
        const posts = response.data.borderPosts || [];
        setBorderPosts(posts);
        // Default to the first post that is not closed
        setBorderInfo(posts.find(post => post.currentStatus !== 'closed') || null);
      }
    } catch (err) {
      console.error('Error fetching border info:', err);
    }
  };

  // Estimate from the server's rates and this destination's fees; the final
  // price is recalculated on the server when the booking is created.
  const calculatePrice = async (countryCode) => {
    try {
      setCalculatingPrice(true);

      const response = await apiService.calculateCrossBorderPrice({
        countryCode,
        pickupLocation: bookingData?.pickupLocation,
        deliveryLocation: bookingData?.deliveryLocation,
        vehicleType: bookingData?.vehicleRecommendation?.vehicleType,
        cargoType: bookingData?.cargoType,
        cargoValue: bookingData?.cargoValue,
        insuranceRequired: true
      });

      if (response.success) {
        setPricing(response.data);
      }
    } catch (err) {
      console.error('Error calculating price:', err);
    } finally {
      setCalculatingPrice(false);
    }
  };

  const initializeDocuments = (country) => {
    const docState = {};
    (country.requiredDocuments || []).forEach(doc => {
      docState[documentKey(doc)] = { confirmed: false, file: null };
    });
    setDocuments(docState);
  };

  const toggleDocument = (docKey) => {
    setDocuments(prev => ({
      ...prev,
      [docKey]: { ...prev[docKey], confirmed: !prev[docKey]?.confirmed }
    }));
  };

  const attachDocument = async (doc, fromCamera) => {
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
      const key = documentKey(doc);
      setDocuments(prev => ({
        ...prev,
        [key]: {
          confirmed: true,
          file: {
            uri: asset.uri,
            fileName: asset.fileName || `${key}-${Date.now()}.jpg`,
            mimeType: asset.mimeType || 'image/jpeg'
          }
        }
      }));
    } catch (err) {
      Alert.alert('Attach failed', err.message || 'Unable to attach the document.');
    }
  };

  const attachDocumentFile = async (doc) => {
    try {
      const file = await pickDocument();
      if (!file) return;
      setDocuments(prev => ({ ...prev, [documentKey(doc)]: { confirmed: true, file } }));
    } catch (err) {
      Alert.alert('Attach failed', err.message || 'Unable to attach the document.');
    }
  };

  const chooseDocumentSource = (doc) => {
    Alert.alert(doc.name, 'Attach this document', withCancelOption([
      { text: 'Take Photo', onPress: () => attachDocument(doc, true) },
      { text: 'Gallery', onPress: () => attachDocument(doc, false) },
      { text: 'PDF file', onPress: () => attachDocumentFile(doc) }
    ]), { cancelable: true });
  };

  const handleContinue = () => {
    if (!borderInfo) {
      Alert.alert('Border Post Required', 'Please choose an open border post for this shipment.');
      return;
    }

    // Each required document must be confirmed (or attached)
    const requiredDocs = (selectedCountry?.requiredDocuments || []).filter(doc => doc.required !== false);
    const missing = requiredDocs.filter(doc => !documents[documentKey(doc)]?.confirmed);
    if (missing.length > 0) {
      Alert.alert(
        'Documents Required',
        `Please confirm or attach: ${missing.map(doc => doc.name).join(', ')}.`,
        [{ text: 'OK' }]
      );
      return;
    }

    if (!declaration.description.trim()) {
      Alert.alert('Customs Details Required', 'Please describe the cargo for customs.');
      return;
    }

    // Ticked but not attached: allowed, but the trip cannot start until uploaded
    const notAttached = requiredDocs.filter(doc => !documents[documentKey(doc)]?.file);
    if (uploadsBlockPickup && notAttached.length > 0) {
      Alert.alert(
        'Uploads needed before pickup',
        `The driver cannot collect this load until these are uploaded: ${notAttached.map(doc => doc.name).join(', ')}. You can attach them now, or upload them later from the booking.`,
        [
          { text: 'Attach now', style: 'cancel' },
          { text: 'Upload later', onPress: continueToReview }
        ]
      );
      return;
    }
    continueToReview();
  };

  const continueToReview = () => {
    const documentChecklist = {};
    Object.entries(documents).forEach(([key, value]) => {
      documentChecklist[key] = Boolean(value?.confirmed);
    });
    const crossBorderDocuments = (selectedCountry?.requiredDocuments || [])
      .map(doc => ({ type: documentKey(doc), name: doc.name, file: documents[documentKey(doc)]?.file }))
      .filter(doc => doc.file);

    updateBookingData({
      isCrossBorder: true,
      // Sent as `crossBorder` to /bookings/create-with-payment and validated there
      crossBorderDetails: {
        destinationCountry: selectedCountry.countryCode,
        destinationCountryName: selectedCountry.countryName,
        borderPost: borderInfo.name,
        documentChecklist,
        cargoDeclaration: {
          hsCode: declaration.hsCode.trim(),
          description: declaration.description.trim(),
          declaredValue: parseFloat(bookingData?.cargoValue) || 0,
          countryOfOrigin: declaration.countryOfOrigin.trim(),
          intendedUse: declaration.intendedUse.trim(),
          dangerousGoods: declaration.dangerousGoods
        },
        preferences: {
          preferredCrossingTime: preferences.preferredCrossingTime.trim(),
          customsBroker: preferences.customsBroker.trim()
        },
        yellowCardRequired: true
      },
      // Uploaded to the booking right after it is created
      crossBorderDocuments,
      crossBorderPricing: pricing
    });
    navigateTo('booking-review');
  };

  if (loading) {
    return (
      <SafeAreaView edges={['top','left','right','bottom']} style={styles.container}>
        <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
        <View style={styles.header}>
          <TouchableOpacity
            onPress={() => navigateTo('create-booking')}
            style={styles.backButton}
          >
            <MaterialIcons name="arrow-back" size={24} color="white" />
          </TouchableOpacity>
          <View style={styles.headerContent}>
            <Text style={styles.headerTitle}>Cross-Border Shipping</Text>
            <Text style={styles.headerSubtitle}>SADC regional transport</Text>
          </View>
        </View>
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color="#0C2D48" />
          <Text style={styles.loadingText}>Loading destinations...</Text>
        </View>
      </SafeAreaView>
    );
  }

  if (error) {
    return (
      <SafeAreaView edges={['top','left','right','bottom']} style={styles.container}>
        <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
        <View style={styles.header}>
          <TouchableOpacity
            onPress={() => navigateTo('create-booking')}
            style={styles.backButton}
          >
            <MaterialIcons name="arrow-back" size={24} color="white" />
          </TouchableOpacity>
          <View style={styles.headerContent}>
            <Text style={styles.headerTitle}>Cross-Border Shipping</Text>
          </View>
        </View>
        <View style={styles.errorContainer}>
          <MaterialIcons name="error-outline" size={64} color="#dc2626" />
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity style={styles.retryButton} onPress={fetchDestinations}>
            <Text style={styles.retryButtonText}>Retry</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView edges={['top','left','right','bottom']} style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />

      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => navigateTo('create-booking')}
          style={styles.backButton}
        >
          <MaterialIcons name="arrow-back" size={24} color="white" />
        </TouchableOpacity>
        <View style={styles.headerContent}>
          <Text style={styles.headerTitle}>Cross-Border Shipping</Text>
          <Text style={styles.headerSubtitle}>SADC regional transport</Text>
        </View>
      </View>

      <ScrollView style={styles.scrollView} showsVerticalScrollIndicator={false}>
        <View style={styles.content}>
          {/* Country Selection */}
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Select Destination Country</Text>
            <View style={styles.countriesContainer}>
              {countries.map((country) => (
                <CountryCard
                  key={country.countryCode}
                  country={country}
                  selected={selectedCountry?.countryCode === country.countryCode}
                  onSelect={() => setSelectedCountry(country)}
                />
              ))}
            </View>
          </View>

          {selectedCountry && (
            <>
              {/* Requirements Alert */}
              <View style={styles.alertCard}>
                <MaterialIcons name="warning" size={20} color="#92400e" />
                <View style={styles.alertContent}>
                  <Text style={styles.alertTitle}>Additional Requirements</Text>
                  <Text style={styles.alertText}>
                    Cross-border shipments require additional documentation and insurance
                  </Text>
                </View>
              </View>

              {/* Driver Requirements */}
              {selectedCountry.driverRequirements && (
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Driver Requirements</Text>
                  <View style={styles.requirementsList}>
                    {selectedCountry.driverRequirements.map((req, index) => (
                      <RequirementItem
                        key={index}
                        text={req.requirement}
                        checked={req.mandatory}
                      />
                    ))}
                  </View>
                </View>
              )}

              {/* Document Checklist */}
              {selectedCountry.requiredDocuments && (
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Required Documents</Text>
                  <View style={styles.documentsList}>
                    {selectedCountry.requiredDocuments.map((doc, index) => {
                      const docKey = documentKey(doc);
                      return (
                        <DocumentCheckItem
                          key={index}
                          label={doc.name}
                          description={doc.description}
                          required={doc.required}
                          checked={documents[docKey]?.confirmed || false}
                          attached={Boolean(documents[docKey]?.file)}
                          attachedLabel={isPdfFile(documents[docKey]?.file) ? 'PDF attached' : 'Photo attached'}
                          onToggle={() => toggleDocument(docKey)}
                          onAttach={() => chooseDocumentSource(doc)}
                        />
                      );
                    })}
                    <Text style={styles.hintText}>
                      {uploadsBlockPickup
                        ? 'Attach a photo or PDF of each document. Pickup cannot start until every required document is uploaded.'
                        : 'Tick documents you will hand to the driver, or attach a photo or PDF to upload it with the booking.'}
                    </Text>
                  </View>
                </View>
              )}

              {/* Border Post Selection */}
              {borderPosts.length > 1 && (
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Border Post</Text>
                  <View style={styles.documentsList}>
                    {borderPosts.map((post) => {
                      const closed = post.currentStatus === 'closed';
                      const selected = borderInfo?.name === post.name;
                      return (
                        <TouchableOpacity
                          key={post.name}
                          style={[styles.documentItem, selected && styles.borderPostSelected, closed && styles.borderPostClosed]}
                          onPress={() => !closed && setBorderInfo(post)}
                          disabled={closed}
                          activeOpacity={0.7}
                        >
                          <Text style={styles.documentLabel}>{post.name}</Text>
                          <Text style={styles.requiredText}>
                            {closed ? 'Closed' : selected ? 'Selected' : post.currentStatus}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                </View>
              )}

              {/* Customs Declaration */}
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Customs Details</Text>
                <DeclarationField
                  label="Cargo description (for customs) *"
                  value={declaration.description}
                  onChangeText={(text) => setDeclaration(prev => ({ ...prev, description: text }))}
                  placeholder="e.g. Industrial mixing equipment"
                />
                <DeclarationField
                  label="HS code"
                  value={declaration.hsCode}
                  onChangeText={(text) => setDeclaration(prev => ({ ...prev, hsCode: text }))}
                  placeholder="e.g. 84798990"
                  keyboardType="number-pad"
                />
                <DeclarationField
                  label="Country of origin"
                  value={declaration.countryOfOrigin}
                  onChangeText={(text) => setDeclaration(prev => ({ ...prev, countryOfOrigin: text }))}
                />
                <DeclarationField
                  label="Intended use in destination"
                  value={declaration.intendedUse}
                  onChangeText={(text) => setDeclaration(prev => ({ ...prev, intendedUse: text }))}
                  placeholder="e.g. Resale, own use, transit"
                />
                <View style={styles.switchRow}>
                  <Text style={styles.fieldLabel}>Dangerous goods</Text>
                  <Switch
                    value={declaration.dangerousGoods}
                    onValueChange={(value) => setDeclaration(prev => ({ ...prev, dangerousGoods: value }))}
                    trackColor={{ false: '#767577', true: '#0C2D48' }}
                  />
                </View>
                <DeclarationField
                  label="Preferred crossing time"
                  value={preferences.preferredCrossingTime}
                  onChangeText={(text) => setPreferences(prev => ({ ...prev, preferredCrossingTime: text }))}
                  placeholder={borderInfo?.bestCrossingTimes || 'e.g. 6AM - 10AM'}
                />
                <DeclarationField
                  label="Customs broker (if using one)"
                  value={preferences.customsBroker}
                  onChangeText={(text) => setPreferences(prev => ({ ...prev, customsBroker: text }))}
                />
              </View>

              {/* Border Information */}
              {borderInfo && (
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Border Information</Text>
                  <View style={styles.borderInfo}>
                    <View style={styles.infoRow}>
                      <Text style={styles.infoLabel}>Border Post</Text>
                      <Text style={styles.infoValue}>{borderInfo.name}</Text>
                    </View>
                    <View style={styles.infoRow}>
                      <Text style={styles.infoLabel}>Current Status</Text>
                      <Text style={[
                        styles.infoValue,
                        borderInfo.currentStatus === 'open' ? styles.statusOpen : styles.statusCongested
                      ]}>
                        {borderInfo.currentStatus?.charAt(0).toUpperCase() + borderInfo.currentStatus?.slice(1)}
                      </Text>
                    </View>
                    <View style={styles.infoRow}>
                      <Text style={styles.infoLabel}>Current Wait Time</Text>
                      <Text style={[styles.infoValue, styles.waitTime]}>
                        {borderInfo.averageWaitTime?.min}-{borderInfo.averageWaitTime?.max} hours
                      </Text>
                    </View>
                    <View style={styles.infoRow}>
                      <Text style={styles.infoLabel}>Operating Hours</Text>
                      <Text style={styles.infoValue}>{borderInfo.operatingHours}</Text>
                    </View>
                    <View style={styles.infoRow}>
                      <Text style={styles.infoLabel}>Best Crossing Time</Text>
                      <Text style={[styles.infoValue, styles.bestTime]}>
                        {borderInfo.bestCrossingTimes}
                      </Text>
                    </View>
                  </View>
                </View>
              )}

              {/* Pricing */}
              {calculatingPrice ? (
                <View style={styles.pricingCard}>
                  <ActivityIndicator size="small" color="#0C2D48" />
                  <Text style={styles.calculatingText}>Calculating price...</Text>
                </View>
              ) : pricing && (
                <View style={styles.pricingCard}>
                  <Text style={styles.cardTitle}>Pricing Estimate</Text>
                  <View style={styles.pricingBreakdown}>
                    <View style={styles.priceRow}>
                      <Text style={styles.priceLabel}>Base transport</Text>
                      <Text style={styles.priceValue}>${pricing.breakdown.baseTransport}</Text>
                    </View>
                    <View style={styles.priceRow}>
                      <Text style={styles.priceLabel}>Cross-border surcharge</Text>
                      <Text style={styles.priceValue}>${pricing.breakdown.crossBorderSurcharge}</Text>
                    </View>
                    <View style={styles.priceRow}>
                      <Text style={styles.priceLabel}>Yellow Card insurance</Text>
                      <Text style={styles.priceValue}>${pricing.breakdown.yellowCardInsurance}</Text>
                    </View>
                    <View style={styles.priceRow}>
                      <Text style={styles.priceLabel}>Documentation handling</Text>
                      <Text style={styles.priceValue}>${pricing.breakdown.documentationHandling}</Text>
                    </View>
                    {pricing.breakdown.customsClearanceFee > 0 && (
                      <View style={styles.priceRow}>
                        <Text style={styles.priceLabel}>Customs clearance</Text>
                        <Text style={styles.priceValue}>${pricing.breakdown.customsClearanceFee}</Text>
                      </View>
                    )}
                    {pricing.breakdown.transitPermitFee > 0 && (
                      <View style={styles.priceRow}>
                        <Text style={styles.priceLabel}>Transit permit</Text>
                        <Text style={styles.priceValue}>${pricing.breakdown.transitPermitFee}</Text>
                      </View>
                    )}
                    <View style={styles.priceRow}>
                      <Text style={styles.priceLabel}>Platform fee ({pricing.breakdown.platformFeePercentage}%)</Text>
                      <Text style={styles.priceValue}>${pricing.breakdown.platformFee}</Text>
                    </View>
                  </View>
                  <View style={styles.totalRow}>
                    <Text style={styles.totalLabel}>Total Estimate</Text>
                    <Text style={styles.totalValue}>${pricing.total}</Text>
                  </View>
                  {pricing.payout && (
                    <Text style={styles.hintText}>
                      Driver receives ${pricing.payout.transporter} • Platform ${pricing.payout.platform} • Insurer ${pricing.payout.insurer}
                    </Text>
                  )}
                </View>
              )}
            </>
          )}
        </View>
      </ScrollView>

      {/* Bottom Actions */}
      {selectedCountry && (
        <View style={styles.bottomActions}>
          <TouchableOpacity
            style={styles.continueButton}
            onPress={handleContinue}
          >
            <Text style={styles.continueButtonText}>Continue to Review</Text>
            <MaterialIcons name="arrow-forward" size={20} color="white" />
          </TouchableOpacity>
        </View>
      )}
    </SafeAreaView>
  );
};

// Helper Components
const CountryCard = ({ country, selected, onSelect }) => (
  <TouchableOpacity
    style={[
      styles.countryCard,
      selected && styles.countryCardSelected
    ]}
    onPress={onSelect}
    activeOpacity={0.7}
  >
    <View style={styles.countryContent}>
      <Text style={styles.countryFlag}>{country.flag}</Text>
      <View style={styles.countryInfo}>
        <View style={styles.countryHeader}>
          <Text style={styles.countryName}>{country.countryName}</Text>
          {country.isPopular && (
            <View style={styles.popularBadge}>
              <Text style={styles.popularText}>Popular</Text>
            </View>
          )}
        </View>
        <Text style={styles.countryDetails}>
          via {country.borderPosts?.[0]?.name || 'Border'} • {country.distanceFromOrigin?.value || 0} {country.distanceFromOrigin?.unit || 'km'}
        </Text>
      </View>
      {selected && (
        <MaterialIcons name="check-circle" size={24} color="#fbbf24" />
      )}
    </View>
  </TouchableOpacity>
);

const RequirementItem = ({ text, checked }) => (
  <View style={styles.requirementItem}>
    {checked ? (
      <MaterialIcons name="check-circle" size={20} color="#059669" />
    ) : (
      <View style={styles.uncheckedCircle} />
    )}
    <Text style={styles.requirementText}>{text}</Text>
  </View>
);

const DocumentCheckItem = ({ label, description, required, checked, attached, attachedLabel, onToggle, onAttach }) => (
  <View style={styles.documentItem}>
    <TouchableOpacity
      style={styles.documentContent}
      onPress={onToggle}
      activeOpacity={0.7}
    >
      <View style={styles.checkboxContainer}>
        <View style={[
          styles.checkbox,
          checked && styles.checkboxChecked
        ]}>
          {checked && <MaterialIcons name="check" size={16} color="white" />}
        </View>
      </View>
      <View style={styles.documentInfo}>
        <Text style={styles.documentLabel}>{label}</Text>
        {required && <Text style={styles.requiredText}>* Required</Text>}
        {attached && <Text style={styles.attachedText}>{attachedLabel || 'Photo attached'}</Text>}
      </View>
    </TouchableOpacity>
    <TouchableOpacity onPress={onAttach} style={styles.attachButton}>
      <MaterialIcons name={attached ? 'check-circle' : 'attach-file'} size={20} color={attached ? '#059669' : '#0C2D48'} />
    </TouchableOpacity>
  </View>
);

const DeclarationField = ({ label, ...inputProps }) => (
  <View style={styles.fieldGroup}>
    <Text style={styles.fieldLabel}>{label}</Text>
    <TextInput style={styles.fieldInput} placeholderTextColor="#9ca3af" {...inputProps} />
  </View>
);

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#f9fafb',
  },
  header: {
    backgroundColor: '#0C2D48',
    padding: 16,
    paddingTop: 40,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
    borderBottomLeftRadius: 24,
    borderBottomRightRadius: 24,
  },
  backButton: {
    padding: 4,
  },
  headerContent: {
    flex: 1,
  },
  headerTitle: {
    color: 'white',
    fontSize: 20,
    fontWeight: 'bold',
  },
  headerSubtitle: {
    color: 'white',
    fontSize: 14,
    opacity: 0.9,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  loadingText: {
    marginTop: 12,
    fontSize: 16,
    color: '#6b7280',
  },
  errorContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  errorText: {
    fontSize: 16,
    color: '#dc2626',
    textAlign: 'center',
    marginTop: 12,
    marginBottom: 20,
  },
  retryButton: {
    backgroundColor: '#0C2D48',
    paddingHorizontal: 24,
    paddingVertical: 12,
    borderRadius: 8,
  },
  retryButtonText: {
    color: 'white',
    fontWeight: '600',
  },
  scrollView: {
    flex: 1,
  },
  content: {
    padding: 16,
    gap: 16,
  },
  section: {
    gap: 12,
  },
  sectionTitle: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#1f2937',
  },
  countriesContainer: {
    gap: 12,
  },
  countryCard: {
    backgroundColor: 'white',
    borderWidth: 2,
    borderColor: '#e5e7eb',
    borderRadius: 12,
    padding: 16,
  },
  countryCardSelected: {
    borderColor: '#0C2D48',
    backgroundColor: '#faf5ff',
  },
  countryContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  countryFlag: {
    fontSize: 32,
  },
  countryInfo: {
    flex: 1,
  },
  countryHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 4,
  },
  countryName: {
    fontSize: 16,
    fontWeight: 'bold',
    color: '#1f2937',
  },
  popularBadge: {
    backgroundColor: '#dbeafe',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 12,
  },
  popularText: {
    fontSize: 12,
    color: '#1e40af',
    fontWeight: '500',
  },
  countryDetails: {
    fontSize: 14,
    color: '#6b7280',
  },
  alertCard: {
    flexDirection: 'row',
    backgroundColor: '#fef3c7',
    borderWidth: 1,
    borderColor: '#f59e0b',
    borderRadius: 12,
    padding: 16,
    gap: 12,
  },
  alertContent: {
    flex: 1,
  },
  alertTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: '#92400e',
    marginBottom: 4,
  },
  alertText: {
    fontSize: 14,
    color: '#92400e',
  },
  card: {
    backgroundColor: 'white',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#e5e7eb',
    padding: 16,
    gap: 16,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: 'bold',
    color: '#1f2937',
  },
  requirementsList: {
    gap: 12,
  },
  requirementItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  uncheckedCircle: {
    width: 20,
    height: 20,
    borderWidth: 2,
    borderColor: '#d1d5db',
    borderRadius: 10,
  },
  requirementText: {
    fontSize: 14,
    color: '#374151',
  },
  documentsList: {
    gap: 12,
  },
  documentItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#f9fafb',
    borderRadius: 8,
    padding: 12,
  },
  documentContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  checkboxContainer: {
    width: 24,
    height: 24,
    justifyContent: 'center',
    alignItems: 'center',
  },
  checkbox: {
    width: 20,
    height: 20,
    borderWidth: 2,
    borderColor: '#d1d5db',
    borderRadius: 4,
    justifyContent: 'center',
    alignItems: 'center',
  },
  checkboxChecked: {
    backgroundColor: '#0C2D48',
    borderColor: '#0C2D48',
  },
  documentInfo: {
    gap: 2,
  },
  documentLabel: {
    fontSize: 14,
    fontWeight: '500',
    color: '#1f2937',
  },
  requiredText: {
    fontSize: 12,
    color: '#dc2626',
  },
  attachedText: {
    fontSize: 12,
    color: '#059669',
  },
  attachButton: {
    padding: 6,
  },
  hintText: {
    fontSize: 12,
    color: '#6b7280',
    marginTop: 8,
  },
  borderPostSelected: {
    borderWidth: 1,
    borderColor: '#0C2D48',
  },
  borderPostClosed: {
    opacity: 0.5,
  },
  fieldGroup: {
    marginBottom: 12,
  },
  fieldLabel: {
    fontSize: 13,
    color: '#374151',
    marginBottom: 4,
  },
  fieldInput: {
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 14,
    color: '#1f2937',
    backgroundColor: 'white',
  },
  switchRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  borderInfo: {
    gap: 12,
  },
  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  infoLabel: {
    fontSize: 14,
    color: '#6b7280',
  },
  infoValue: {
    fontSize: 14,
    fontWeight: '500',
    color: '#1f2937',
  },
  statusOpen: {
    color: '#059669',
  },
  statusCongested: {
    color: '#ea580c',
  },
  waitTime: {
    color: '#ea580c',
  },
  bestTime: {
    color: '#059669',
  },
  pricingCard: {
    backgroundColor: '#faf5ff',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#e9d5ff',
    padding: 16,
    gap: 16,
  },
  calculatingText: {
    textAlign: 'center',
    color: '#6b7280',
    marginTop: 8,
  },
  pricingBreakdown: {
    gap: 8,
  },
  priceRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  priceLabel: {
    fontSize: 14,
    color: '#6b7280',
  },
  priceValue: {
    fontSize: 14,
    fontWeight: '500',
    color: '#1f2937',
  },
  totalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderTopWidth: 1,
    borderTopColor: '#e9d5ff',
    paddingTop: 12,
  },
  totalLabel: {
    fontSize: 16,
    fontWeight: 'bold',
    color: '#1f2937',
  },
  totalValue: {
    fontSize: 20,
    fontWeight: 'bold',
    color: '#0C2D48',
  },
  bottomActions: {
    padding: 16,
    backgroundColor: 'white',
    borderTopWidth: 1,
    borderTopColor: '#e5e7eb',
  },
  continueButton: {
    backgroundColor: '#0C2D48',
    borderRadius: 12,
    paddingVertical: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  continueButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: 'white',
  },
});

export default CrossBorderBookingScreen;
