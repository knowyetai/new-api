package controller

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service/lianlianpay"
	"github.com/QuantumNous/new-api/setting"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

const lianlianTestUserID = 77

const lianlianTestIdempotencyKey = "lianlian-test-create-order"

const lianlianTestCreatePayResponse = `{"ret_code":"0000","ret_msg":"交易成功","payload":"https://qr.alipay.com/bax1","mch_id":"2020042200284052","platform_txno":"LL20261016001","txn_seqno":"{{trade_no}}","order_amount":"{{order_amount}}"}`

type lianlianTestEnv struct {
	db              *gorm.DB
	gateway         *httptest.Server
	merchantPubKey  string
	platformPrivKey string
	queryResponse   string
	queryResponses  map[string]string
	signResponses   bool
	lastPath        string
	lastBody        []byte
	lastSignature   string
	requests        int
}

func newTestRSAKeyPEM(t *testing.T) (privateKeyPEM string, publicKeyPEM string) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	publicDER, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	require.NoError(t, err)
	return string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})),
		string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: publicDER}))
}

func newLianlianTestEnv(t *testing.T, gatewayResponse string) *lianlianTestEnv {
	t.Helper()
	return newLianlianDatabaseTestEnv(t, gatewayResponse, "sqlite", "")
}

func newLianlianDatabaseTestEnv(t *testing.T, gatewayResponse, kind, dsn string) *lianlianTestEnv {
	t.Helper()
	gin.SetMode(gin.TestMode)
	confirmPaymentComplianceForTest(t)

	oldDB, oldLogDB := model.DB, model.LOG_DB
	oldMainType, oldLogType := common.MainDatabaseType(), common.LogDatabaseType()
	oldRedis, oldBatch := common.RedisEnabled, common.BatchUpdateEnabled
	oldQuotaPerUnit := common.QuotaPerUnit
	t.Cleanup(func() {
		model.DB, model.LOG_DB = oldDB, oldLogDB
		common.SetDatabaseTypes(oldMainType, oldLogType)
		common.RedisEnabled, common.BatchUpdateEnabled = oldRedis, oldBatch
		common.QuotaPerUnit = oldQuotaPerUnit
	})

	db, fixtureDSN := newAuditTestDatabase(t, kind, dsn)
	logDB, _ := newAuditTestDatabase(t, kind, dsn)
	// Initialize dialect-dependent column names through the startup path.
	originalSQLite, originalMaster := common.SQLitePath, common.IsMasterNode
	common.IsMasterNode = false
	if kind == "sqlite" {
		common.SQLitePath = fixtureDSN
		t.Setenv("SQL_DSN", "local")
	} else {
		t.Setenv("SQL_DSN", fixtureDSN)
	}
	t.Setenv("LOG_SQL_DSN", "")
	require.NoError(t, model.InitDB())
	initializedDB, err := model.DB.DB()
	require.NoError(t, err)
	require.NoError(t, initializedDB.Close())
	common.SQLitePath, common.IsMasterNode = originalSQLite, originalMaster
	require.NoError(t, db.AutoMigrate(&model.User{}, &model.TopUp{}, &model.Option{}, &model.BillingUnit{}, &model.BillingUnitMember{}))
	require.NoError(t, logDB.AutoMigrate(&model.Log{}, &model.AuditLog{}))
	model.DB, model.LOG_DB = db, logDB
	common.SetDatabaseTypes(common.MainDatabaseType(), common.MainDatabaseType())
	var version string
	versionSQL := "SELECT VERSION()"
	if kind == "sqlite" {
		versionSQL = "SELECT sqlite_version()"
	}
	require.NoError(t, db.Raw(versionSQL).Scan(&version).Error)
	t.Logf("database version: %s", version)
	common.RedisEnabled = false
	common.BatchUpdateEnabled = false
	common.QuotaPerUnit = 500000
	t.Cleanup(func() {
		for _, handle := range []*gorm.DB{db, logDB} {
			native, dbErr := handle.DB()
			if dbErr == nil {
				_ = native.Close()
			}
		}
	})

	require.NoError(t, db.Create(&model.User{
		Id:        lianlianTestUserID,
		Username:  "lianlian_topup_user",
		Email:     "lianlian@example.test",
		AffCode:   "lianlian-topup-aff",
		Quota:     1000,
		Status:    common.UserStatusEnabled,
		CreatedAt: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC).Unix(),
	}).Error)

	env := &lianlianTestEnv{
		db:             db,
		queryResponses: make(map[string]string),
		signResponses:  true,
	}
	merchantPriv, merchantPub := newTestRSAKeyPEM(t)
	platformPriv, platformPub := newTestRSAKeyPEM(t)
	env.merchantPubKey = merchantPub
	env.platformPrivKey = platformPriv

	env.gateway = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		env.requests++
		env.lastPath = r.URL.Path
		env.lastSignature = r.Header.Get(lianlianpay.HeaderSignatureData)
		body, readErr := io.ReadAll(r.Body)
		require.NoError(t, readErr)
		env.lastBody = body
		var requestPayload struct {
			OrderAmount string `json:"order_amount"`
			TxnSeqno    string `json:"txn_seqno"`
		}
		require.NoError(t, common.Unmarshal(body, &requestPayload))
		responseBody := gatewayResponse
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, lianlianpay.OrderQueryPath) {
			responseBody = env.queryResponse
			if configured, ok := env.queryResponses[requestPayload.TxnSeqno]; ok {
				responseBody = configured
			}
		} else {
			responseBody = strings.ReplaceAll(responseBody, "{{trade_no}}", requestPayload.TxnSeqno)
			responseBody = strings.ReplaceAll(responseBody, "{{order_amount}}", requestPayload.OrderAmount)
		}
		if env.signResponses {
			signature, signErr := lianlianpay.Sign(env.platformPrivKey, []byte(responseBody))
			require.NoError(t, signErr)
			w.Header().Set(lianlianpay.HeaderSignatureData, signature)
		}
		_, _ = w.Write([]byte(responseBody))
	}))
	t.Cleanup(env.gateway.Close)

	oldTeamTopUp := setting.LianlianTeamTopUpEnabled
	setting.LianlianTeamTopUpEnabled = false
	oldLianlian := setting.LianlianEnabled
	oldEnv := setting.LianlianEnv
	oldGateway := setting.LianlianGateway
	oldMchID := setting.LianlianMchId
	oldPrivateKey := setting.LianlianPrivateKey
	oldPublicCert := setting.LianlianPlatformPublicCert
	oldBusiType := setting.LianlianBusiType
	oldRiskCategory := setting.LianlianRiskCategory
	oldMinTopUp := operation_setting.MinTopUp
	oldCallback := operation_setting.CustomCallbackAddress
	oldPrice := operation_setting.Price
	oldExchangeRate := operation_setting.USDExchangeRate
	oldDisplayType := operation_setting.GetGeneralSetting().QuotaDisplayType
	oldRatios := common.TopupGroupRatio2JSONString()
	t.Cleanup(func() {
		setting.LianlianTeamTopUpEnabled = oldTeamTopUp
		setting.LianlianEnabled = oldLianlian
		setting.LianlianEnv = oldEnv
		setting.LianlianGateway = oldGateway
		setting.LianlianMchId = oldMchID
		setting.LianlianPrivateKey = oldPrivateKey
		setting.LianlianPlatformPublicCert = oldPublicCert
		setting.LianlianBusiType = oldBusiType
		setting.LianlianRiskCategory = oldRiskCategory
		operation_setting.MinTopUp = oldMinTopUp
		operation_setting.CustomCallbackAddress = oldCallback
		operation_setting.Price = oldPrice
		operation_setting.USDExchangeRate = oldExchangeRate
		operation_setting.GetGeneralSetting().QuotaDisplayType = oldDisplayType
		require.NoError(t, common.UpdateTopupGroupRatioByJSONString(oldRatios))
	})

	setting.LianlianEnabled = true
	setting.LianlianEnv = lianlianpay.EnvTest
	setting.LianlianGateway = env.gateway.URL + "/mch"
	setting.LianlianMchId = "2020042200284052"
	setting.LianlianPrivateKey = merchantPriv
	setting.LianlianPlatformPublicCert = platformPub
	setting.LianlianBusiType = lianlianpay.DefaultBusiType
	setting.LianlianRiskCategory = lianlianpay.DefaultRiskCategory
	operation_setting.MinTopUp = 1
	operation_setting.CustomCallbackAddress = "https://api.example.test"
	operation_setting.Price = 7.3
	operation_setting.USDExchangeRate = 7.3
	operation_setting.GetGeneralSetting().QuotaDisplayType = operation_setting.QuotaDisplayTypeCNY
	require.NoError(t, common.UpdateTopupGroupRatioByJSONString(`{"default":1}`))
	return env
}

func lianlianTestRouter(userId int, roles ...int) *gin.Engine {
	router := gin.New()
	router.Use(func(c *gin.Context) {
		c.Set("id", userId)
		role := common.RoleCommonUser
		if len(roles) > 0 {
			role = roles[0]
		}
		c.Set("role", role)
	})
	router.POST("/lianlian/pay", RequestLianlianPay)
	router.POST("/billing-units/:id/lianlian/amount", RequestTeamLianlianAmount)
	router.POST("/billing-units/:id/lianlian/pay", RequestTeamLianlianPay)
	router.GET("/billing-units/:id/lianlian/order/:tradeNo", GetTeamLianlianOrder)
	router.POST("/billing-units/:id/lianlian/order/:tradeNo/cancel", CancelTeamLianlianOrder)
	router.GET("/billing-units/:id/topups", GetTeamTopups)
	router.POST("/lianlian/amount", RequestLianlianAmount)
	router.POST("/lianlian/notify", LianlianNotify)
	router.GET("/lianlian/order/:tradeNo", GetLianlianOrder)
	router.POST("/lianlian/order/:tradeNo/cancel", CancelLianlianOrder)
	router.GET("/topup/info", GetTopUpInfo)
	router.GET("/option", GetOptions)
	router.PUT("/option", UpdateOption)
	router.POST("/option/lianlian/save", SaveLianlianSettings)
	return router
}

func lianlianTestPost(t *testing.T, router *gin.Engine, path string, body string) *httptest.ResponseRecorder {
	t.Helper()
	return lianlianTestPostWithHeaders(t, router, path, body, nil)
}

func lianlianTestPostWithHeaders(t *testing.T, router *gin.Engine, path string, body string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	for key, value := range headers {
		request.Header.Set(key, value)
	}
	router.ServeHTTP(recorder, request)
	return recorder
}

func postLianlianPay(t *testing.T, router *gin.Engine, body string) *httptest.ResponseRecorder {
	t.Helper()
	return lianlianTestPostWithHeaders(t, router, "/lianlian/pay", body, map[string]string{
		lianlianIdempotencyKeyHeader: lianlianTestIdempotencyKey,
	})
}

func postLianlianNotify(t *testing.T, router *gin.Engine, body string, signature string) *httptest.ResponseRecorder {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/lianlian/notify", strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set(lianlianpay.HeaderSignatureData, signature)
	router.ServeHTTP(recorder, request)
	return recorder
}

func lianlianNotifyBody(t *testing.T, env *lianlianTestEnv, tradeNo string, amount string) (string, string) {
	t.Helper()
	return lianlianNotifyBodyFor(t, env, tradeNo, amount, setting.LianlianMchId, lianlianpay.PayTypeAlipayNative)
}

func lianlianNotifyBodyFor(t *testing.T, env *lianlianTestEnv, tradeNo string, amount string, mchID string, payType string) (string, string) {
	t.Helper()
	body := fmt.Sprintf(
		`{"mch_id":%q,"txn_seqno":%q,"order_amount":%q,"result_pay":"SUCCESS","platform_txno":"LL2026101600PLAT","pay_method_infos":[{"pay_type":%q,"amount":%q}]}`,
		mchID, tradeNo, amount, payType, amount,
	)
	signature, err := lianlianpay.Sign(env.platformPrivKey, []byte(body))
	require.NoError(t, err)
	return body, signature
}

func TestRequestLianlianPayCreatesOrderAndQRCode(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	operation_setting.Price = 99

	recorder := postLianlianPay(t, router, `{"amount":1000,"payment_method":" alipay "}`)
	require.Equal(t, http.StatusOK, recorder.Code)
	require.Contains(t, recorder.Body.String(), `"message":"success"`)
	require.Contains(t, recorder.Body.String(), `"qr_code":"https://qr.alipay.com/bax1"`)
	assert.NotContains(t, recorder.Body.String(), "money_cents")

	var response struct {
		Data struct {
			TradeNo              string  `json:"trade_no"`
			ProviderTradeNo      string  `json:"provider_trade_no"`
			QRCode               string  `json:"qr_code"`
			Money                float64 `json:"money"`
			Amount               int64   `json:"amount"`
			AmountUnit           string  `json:"amount_unit"`
			RequestID            string  `json:"request_id"`
			RequestedAmountCents int64   `json:"requested_amount_cents"`
			RequestedAmountUnit  string  `json:"requested_amount_unit"`
			PayableAmountCents   int64   `json:"payable_amount_cents"`
			PayableAmountUnit    string  `json:"payable_amount_unit"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	require.NotEmpty(t, response.Data.TradeNo)
	assert.InDelta(t, 10, response.Data.Money, 1e-9)
	assert.Equal(t, int64(1000), response.Data.Amount)
	assert.Equal(t, "CNY_CENT", response.Data.AmountUnit)
	assert.Equal(t, int64(1000), response.Data.RequestedAmountCents)
	assert.Equal(t, "CNY_CENT", response.Data.RequestedAmountUnit)
	assert.Equal(t, int64(1000), response.Data.PayableAmountCents)
	assert.Equal(t, "CNY_CENT", response.Data.PayableAmountUnit)
	assert.Equal(t, "LL20261016001", response.Data.ProviderTradeNo)
	assert.Equal(t, lianlianTestIdempotencyKey, response.Data.RequestID)

	order := model.GetTopUpByTradeNo(response.Data.TradeNo)
	require.NotNil(t, order)
	assert.Equal(t, model.PaymentProviderLianlian, order.PaymentProvider)
	assert.Equal(t, "alipay", order.PaymentMethod)
	assert.Equal(t, int64(1000), order.Amount)
	assert.Equal(t, model.AmountUnitCNYCent, order.AmountUnit)
	assert.InDelta(t, 1000, order.Money, 1e-9)
	assert.Equal(t, "LL20261016001", order.ProviderTradeNo)
	assert.Equal(t, common.TopUpStatusPending, order.Status)
	require.NotNil(t, order.LianlianRequestID)
	assert.Equal(t, lianlianTestIdempotencyKey, *order.LianlianRequestID)

	assert.Equal(t, "/mch"+lianlianpay.CreatePayPath, env.lastPath)
	assert.NotEmpty(t, env.lastSignature)
	verified, err := lianlianpay.Verify(env.merchantPubKey, env.lastBody, env.lastSignature)
	require.NoError(t, err)
	assert.True(t, verified)
	assert.Contains(t, string(env.lastBody), `"order_amount":"10.00"`)
	assert.Contains(t, string(env.lastBody), `"pay_expire":15`)
	assert.Contains(t, string(env.lastBody), `"pay_type":"ALIPAY_NATIVE"`)
	assert.Contains(t, string(env.lastBody), `"notify_url":"https://api.example.test/api/user/lianlian/notify"`)
	var createRequest struct {
		RiskItem   string            `json:"risk_item"`
		DeviceInfo map[string]string `json:"device_info"`
	}
	require.NoError(t, common.Unmarshal(env.lastBody, &createRequest))
	assert.Equal(t, "new-api-user-77", createRequest.DeviceInfo["device_id"])
	assert.Contains(t, createRequest.RiskItem, `"user_info_mercht_userlogin":"lianlian_topup_user"`)
	assert.Contains(t, createRequest.RiskItem, `"user_info_mail":"lianlian@example.test"`)
	assert.Contains(t, createRequest.RiskItem, `"user_info_dt_registe":"20260102110405"`)

	query := httptest.NewRecorder()
	router.ServeHTTP(query, httptest.NewRequest(http.MethodGet, "/lianlian/order/"+response.Data.TradeNo, nil))
	assert.Contains(t, query.Body.String(), `"status":"pending"`)
	assert.Contains(t, query.Body.String(), `"provider_trade_no":"LL20261016001"`)
	assert.Contains(t, query.Body.String(), `"amount":1000`)
	assert.Contains(t, query.Body.String(), `"amount_unit":"CNY_CENT"`)
	assert.Contains(t, query.Body.String(), `"money":10`)
	assert.NotContains(t, query.Body.String(), "money_cents")
}

func TestRequestLianlianPayReplaysIdempotentCreate(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	body := `{"amount":1000,"payment_method":"alipay"}`

	first := postLianlianPay(t, router, body)
	second := postLianlianPay(t, router, body)
	require.Contains(t, first.Body.String(), `"message":"success"`)
	require.Contains(t, second.Body.String(), `"message":"success"`)

	var firstResponse, secondResponse struct {
		Data struct {
			TradeNo string `json:"trade_no"`
			QRCode  string `json:"qr_code"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(first.Body.Bytes(), &firstResponse))
	require.NoError(t, common.Unmarshal(second.Body.Bytes(), &secondResponse))
	assert.NotEmpty(t, firstResponse.Data.TradeNo)
	assert.Equal(t, firstResponse.Data.TradeNo, secondResponse.Data.TradeNo)
	assert.Equal(t, firstResponse.Data.QRCode, secondResponse.Data.QRCode)
	assert.Equal(t, 1, env.requests)

	var orderCount int64
	require.NoError(t, env.db.Model(&model.TopUp{}).Count(&orderCount).Error)
	assert.Equal(t, int64(1), orderCount)
}

func TestRequestLianlianPayRejectsConflictingIdempotencyKey(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	require.Contains(t,
		postLianlianPay(t, router, `{"amount":1000,"payment_method":"alipay"}`).Body.String(),
		`"message":"success"`,
	)

	for _, tc := range []struct {
		name string
		body string
	}{
		{name: "amount", body: `{"amount":2000,"payment_method":"alipay"}`},
		{name: "payment method", body: `{"amount":1000,"payment_method":"wxpay"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recorder := postLianlianPay(t, router, tc.body)
			assert.Contains(t, recorder.Body.String(), `"code":"LIANLIAN_IDEMPOTENCY_CONFLICT"`)
		})
	}
	assert.Equal(t, 1, env.requests)
}

func TestRequestLianlianPayBindsCheckoutToAuthenticatedOperator(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	body := fmt.Sprintf(`{"amount_cents":1000,"payment_method":"alipay","request_id":"checkout","expected_user_id":%d}`, lianlianTestUserID)
	other := lianlianTestRouter(lianlianTestUserID + 1)
	rejected := lianlianTestPost(t, other, "/lianlian/pay", body)
	require.Equal(t, http.StatusConflict, rejected.Code)
	assert.Contains(t, rejected.Body.String(), "LIANLIAN_ACCOUNT_CHANGED")
	assert.Zero(t, env.requests)

	owner := lianlianTestRouter(lianlianTestUserID)
	accepted := lianlianTestPost(t, owner, "/lianlian/pay", body)
	require.Contains(t, accepted.Body.String(), `"message":"success"`)
	assert.Equal(t, 1, env.requests)
}

func TestRequestLianlianPayValidatesIdempotencyKey(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	body := `{"amount":1000,"payment_method":"alipay"}`

	missing := lianlianTestPost(t, router, "/lianlian/pay", body)
	assert.Contains(t, missing.Body.String(), `"code":"LIANLIAN_REQUEST_ID_INVALID"`)

	tooLong := lianlianTestPostWithHeaders(t, router, "/lianlian/pay", body, map[string]string{
		lianlianIdempotencyKeyHeader: strings.Repeat("a", 65),
	})
	assert.Contains(t, tooLong.Body.String(), `"code":"LIANLIAN_REQUEST_ID_INVALID"`)

	mismatch := lianlianTestPostWithHeaders(t, router, "/lianlian/pay",
		`{"amount":1000,"payment_method":"alipay","request_id":"body-key"}`,
		map[string]string{lianlianIdempotencyKeyHeader: "header-key"},
	)
	assert.Contains(t, mismatch.Body.String(), `"code":"LIANLIAN_IDEMPOTENCY_KEY_MISMATCH"`)
	assert.Zero(t, env.requests)

	fromBody := lianlianTestPost(t, router, "/lianlian/pay",
		`{"amount":1000,"payment_method":"alipay","request_id":"body-key"}`,
	)
	assert.Contains(t, fromBody.Body.String(), `"message":"success"`)
	assert.Contains(t, fromBody.Body.String(), `"request_id":"body-key"`)
	assert.Equal(t, 1, env.requests)
}

func TestRequestLianlianPayRejectsUnsignedGatewayResponse(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	env.signResponses = false
	router := lianlianTestRouter(lianlianTestUserID)

	recorder := postLianlianPay(t, router, `{"amount":1000,"payment_method":"alipay"}`)
	assert.Contains(t, recorder.Body.String(), `"message":"error"`)
	assert.NotContains(t, recorder.Body.String(), `"qr_code"`)

	var orders []model.TopUp
	require.NoError(t, env.db.Where("payment_provider = ?", model.PaymentProviderLianlian).Find(&orders).Error)
	require.Len(t, orders, 1)
	assert.Equal(t, common.TopUpStatusCreateUnknown, orders[0].Status)
}

func TestRequestLianlianPayRejectsMismatchedGatewayOrder(t *testing.T) {
	testCases := []struct {
		name     string
		response string
	}{
		{
			name:     "merchant",
			response: `{"ret_code":"0000","ret_msg":"交易成功","payload":"https://qr.alipay.com/bax1","mch_id":"different-merchant","platform_txno":"LL20261016001","txn_seqno":"{{trade_no}}","order_amount":"{{order_amount}}"}`,
		},
		{
			name:     "order number",
			response: `{"ret_code":"0000","ret_msg":"交易成功","payload":"https://qr.alipay.com/bax1","mch_id":"2020042200284052","platform_txno":"LL20261016001","txn_seqno":"different-order","order_amount":"{{order_amount}}"}`,
		},
		{
			name:     "amount",
			response: `{"ret_code":"0000","ret_msg":"交易成功","payload":"https://qr.alipay.com/bax1","mch_id":"2020042200284052","platform_txno":"LL20261016001","txn_seqno":"{{trade_no}}","order_amount":"9.99"}`,
		},
		{
			name:     "provider trade number",
			response: fmt.Sprintf(`{"ret_code":"0000","ret_msg":"交易成功","payload":"https://qr.alipay.com/bax1","mch_id":"2020042200284052","platform_txno":%q,"txn_seqno":"{{trade_no}}","order_amount":"{{order_amount}}"}`, strings.Repeat("x", 129)),
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			env := newLianlianTestEnv(t, tc.response)
			router := lianlianTestRouter(lianlianTestUserID)

			recorder := postLianlianPay(t, router, `{"amount":1000,"payment_method":"alipay"}`)
			assert.Contains(t, recorder.Body.String(), `"message":"error"`)
			assert.NotContains(t, recorder.Body.String(), `"qr_code"`)

			var orders []model.TopUp
			require.NoError(t, env.db.Where("payment_provider = ?", model.PaymentProviderLianlian).Find(&orders).Error)
			require.Len(t, orders, 1)
			assert.Equal(t, common.TopUpStatusCreateUnknown, orders[0].Status)
		})
	}
}

func TestLianlianUsesCNYAmountWhenQuotaDisplayIsTokens(t *testing.T) {
	newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	operation_setting.GetGeneralSetting().QuotaDisplayType = operation_setting.QuotaDisplayTypeTokens

	recorder := lianlianTestPost(t, router, "/lianlian/amount", `{"amount":1000,"payment_method":"wxpay"}`)
	assert.JSONEq(t, `{"message":"success","data":{"amount_cents":1000,"amount_unit":"CNY_CENT"}}`, recorder.Body.String())
}

func TestTopUpResponsesExposeEffectiveAmountUnit(t *testing.T) {
	encoded, err := common.Marshal(gin.H{"items": topUpResponses([]*model.TopUp{
		{Amount: 1050, Money: 1050, PaymentProvider: model.PaymentProviderLianlian},
		{Amount: 1, Money: 1, AmountUnit: model.AmountUnitCNYCent, PaymentProvider: model.PaymentProviderLianlian},
		{Amount: 10, PaymentProvider: model.PaymentProviderEpay},
	})})
	require.NoError(t, err)

	var response struct {
		Items []struct {
			Amount          int64            `json:"amount"`
			AmountUnit      model.AmountUnit `json:"amount_unit"`
			Money           float64          `json:"money"`
			PaymentProvider string           `json:"payment_provider"`
		} `json:"items"`
	}
	require.NoError(t, common.Unmarshal(encoded, &response))
	require.Len(t, response.Items, 3)
	assert.Equal(t, int64(1050), response.Items[0].Amount)
	assert.Empty(t, response.Items[0].AmountUnit)
	assert.InDelta(t, 10.5, response.Items[0].Money, 1e-9)
	assert.Equal(t, model.PaymentProviderLianlian, response.Items[0].PaymentProvider)
	assert.Equal(t, int64(1), response.Items[1].Amount)
	assert.InDelta(t, 0.01, response.Items[1].Money, 1e-9)
	assert.Equal(t, model.AmountUnitCNYCent, response.Items[1].AmountUnit)
	assert.Equal(t, int64(10), response.Items[2].Amount)
	assert.Equal(t, model.AmountUnitUSD, response.Items[2].AmountUnit)
	assert.Equal(t, model.PaymentProviderEpay, response.Items[2].PaymentProvider)
}

func TestRequestLianlianPayMarksOrderFailedWhenGatewayRejects(t *testing.T) {
	env := newLianlianTestEnv(t, `{"ret_code":"1001","ret_msg":"商户号不存在"}`)
	router := lianlianTestRouter(lianlianTestUserID)

	recorder := postLianlianPay(t, router, `{"amount":1000,"payment_method":"alipay"}`)
	assert.Contains(t, recorder.Body.String(), `"message":"error"`)
	assert.NotContains(t, recorder.Body.String(), `"qr_code"`)

	var orders []model.TopUp
	require.NoError(t, env.db.Where("payment_provider = ?", model.PaymentProviderLianlian).Find(&orders).Error)
	require.Len(t, orders, 1)
	assert.Equal(t, common.TopUpStatusFailed, orders[0].Status)
}

func TestRequestLianlianPayKeepsUnsignedGatewayErrorUnconfirmed(t *testing.T) {
	env := newLianlianTestEnv(t, `{"ret_code":"1007","ret_msg":"获取商户信息失败"}`)
	env.signResponses = false

	_, err := postSignedLianlianRequest(context.Background(), &lianlianpay.SignedRequest{
		URL:        env.gateway.URL + "/mch" + lianlianpay.CreatePayPath,
		Body:       []byte(`{}`),
		MerchantID: setting.LianlianMchId,
	}, setting.LianlianPlatformPublicCert)
	require.ErrorContains(t, err, "连连响应签名无效")
	assert.ErrorContains(t, err, `未验证的响应 ret_code="1007" ret_msg="获取商户信息失败"`)

	recorder := postLianlianPay(t, lianlianTestRouter(lianlianTestUserID), `{"amount":1000,"payment_method":"alipay"}`)
	assert.Contains(t, recorder.Body.String(), `"code":"LIANLIAN_CREATE_UNKNOWN"`)
	var orders []model.TopUp
	require.NoError(t, env.db.Where("payment_provider = ?", model.PaymentProviderLianlian).Find(&orders).Error)
	require.Len(t, orders, 1)
	assert.Equal(t, common.TopUpStatusCreateUnknown, orders[0].Status)
}

func TestRequestLianlianPayMarksOrderCreateUnknownWhenCreateOutcomeIsUncertain(t *testing.T) {
	env := newLianlianTestEnv(t, `{"ret_code":"0000","ret_msg":"受理成功","payload":""}`)
	router := lianlianTestRouter(lianlianTestUserID)

	recorder := postLianlianPay(t, router, `{"amount":1000,"payment_method":"alipay"}`)
	assert.Contains(t, recorder.Body.String(), `"message":"error"`)
	assert.NotContains(t, recorder.Body.String(), `"qr_code"`)

	var orders []model.TopUp
	require.NoError(t, env.db.Where("payment_provider = ?", model.PaymentProviderLianlian).Find(&orders).Error)
	require.Len(t, orders, 1)
	assert.Equal(t, common.TopUpStatusCreateUnknown, orders[0].Status)
	assert.Contains(t, recorder.Body.String(), `"code":"LIANLIAN_CREATE_UNKNOWN"`)
	assert.Contains(t, recorder.Body.String(), orders[0].TradeNo)

	replay := postLianlianPay(t, router, `{"amount":1000,"payment_method":"alipay"}`)
	assert.Contains(t, replay.Body.String(), `"code":"LIANLIAN_CREATE_UNKNOWN"`)
	assert.Contains(t, replay.Body.String(), orders[0].TradeNo)
	assert.Equal(t, 1, env.requests)
}

func TestRequestLianlianPayMarksOrderCreateUnknownWhenGatewayIsUnavailable(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	env.gateway.Close()
	router := lianlianTestRouter(lianlianTestUserID)

	recorder := postLianlianPay(t, router, `{"amount":1000,"payment_method":"alipay"}`)
	assert.Contains(t, recorder.Body.String(), `"message":"error"`)
	assert.NotContains(t, recorder.Body.String(), `"qr_code"`)

	var orders []model.TopUp
	require.NoError(t, env.db.Where("payment_provider = ?", model.PaymentProviderLianlian).Find(&orders).Error)
	require.Len(t, orders, 1)
	assert.Equal(t, common.TopUpStatusCreateUnknown, orders[0].Status)
}

func TestRequestLianlianAmountTreatsAmountAsCNYCents(t *testing.T) {
	newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)

	info := httptest.NewRecorder()
	router.ServeHTTP(info, httptest.NewRequest(http.MethodGet, "/topup/info", nil))
	assert.Contains(t, info.Body.String(), `"lianlian_min_topup":1`)
	assert.Contains(t, info.Body.String(), `"lianlian_amount_unit":"CNY_CENT"`)

	recorder := lianlianTestPost(t, router, "/lianlian/amount", `{"amount":1000,"payment_method":"wxpay"}`)
	assert.JSONEq(t, `{"message":"success","data":{"amount_cents":1000,"amount_unit":"CNY_CENT"}}`, recorder.Body.String())

	recorder = lianlianTestPost(t, router, "/lianlian/amount", `{"amount_cents":1,"payment_method":"wxpay"}`)
	assert.JSONEq(t, `{"message":"success","data":{"amount_cents":1,"amount_unit":"CNY_CENT"}}`, recorder.Body.String())

	recorder = lianlianTestPost(t, router, "/lianlian/amount", `{"amount":1,"amount_cents":2,"payment_method":"wxpay"}`)
	assert.Contains(t, recorder.Body.String(), "amount 与 amount_cents 不一致")

	setting.LianlianEnabled = false
	recorder = lianlianTestPost(t, router, "/lianlian/amount", `{"amount":1000,"payment_method":"wxpay"}`)
	assert.Contains(t, recorder.Body.String(), "充值服务未启用")
	setting.LianlianEnabled = true

	recorder = lianlianTestPost(t, router, "/lianlian/amount", `{"amount":0,"payment_method":"wxpay"}`)
	assert.Contains(t, recorder.Body.String(), "充值金额不能小于 0.01 元")
	recorder = lianlianTestPost(t, router, "/lianlian/amount", `{"amount":1000,"payment_method":"card"}`)
	assert.Contains(t, recorder.Body.String(), "支付方式不存在")
	recorder = lianlianTestPost(t, router, "/lianlian/amount", `{"amount":100000000,"payment_method":"wxpay"}`)
	assert.Contains(t, recorder.Body.String(), "支付金额超出范围")
}

func TestSaveLianlianSettingsValidatesAndPersistsAtomically(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	privateKey, publicKey := newTestRSAKeyPEM(t)

	oldOptions := common.OptionMap
	common.OptionMap = map[string]string{}
	t.Cleanup(func() { common.OptionMap = oldOptions })

	body, err := common.Marshal(saveLianlianSettingsRequest{
		Enabled:           true,
		Env:               lianlianpay.EnvProd,
		Gateway:           "https://gateway.example.test/mch/",
		MerchantID:        "202601010000000001",
		PrivateKey:        privateKey,
		PlatformPublicKey: publicKey,
		BusiType:          "100001",
		RiskCategory:      "2001",
	})
	require.NoError(t, err)
	recorder := lianlianTestPost(t, router, "/option/lianlian/save", string(body))
	require.Contains(t, recorder.Body.String(), `"success":true`)
	assert.Contains(t, recorder.Body.String(), `"private_key_configured":true`)

	assert.True(t, setting.LianlianEnabled)
	assert.Equal(t, lianlianpay.EnvProd, setting.LianlianEnv)
	assert.Equal(t, "https://gateway.example.test/mch", setting.LianlianGateway)
	assert.Equal(t, "202601010000000001", setting.LianlianMchId)
	assert.Equal(t, strings.TrimSpace(privateKey), setting.LianlianPrivateKey)
	assert.Equal(t, strings.TrimSpace(publicKey), setting.LianlianPlatformPublicCert)
	assert.Equal(t, "2001", setting.LianlianRiskCategory)

	var saved model.Option
	require.NoError(t, env.db.Where("key = ?", "LianlianRiskCategory").First(&saved).Error)
	assert.Equal(t, "2001", saved.Value)

	options := httptest.NewRecorder()
	router.ServeHTTP(options, httptest.NewRequest(http.MethodGet, "/option", nil))
	assert.Contains(t, options.Body.String(), `"key":"LianlianPrivateKeyConfigured","value":"true"`)
	assert.NotContains(t, options.Body.String(), "BEGIN RSA PRIVATE KEY")

	invalidBody, err := common.Marshal(saveLianlianSettingsRequest{
		Enabled:    false,
		Env:        lianlianpay.EnvProd,
		MerchantID: "another-merchant",
		PrivateKey: "not-a-pem",
	})
	require.NoError(t, err)
	recorder = lianlianTestPost(t, router, "/option/lianlian/save", string(invalidBody))
	assert.Contains(t, recorder.Body.String(), `"success":false`)
	assert.Equal(t, "202601010000000001", setting.LianlianMchId)

	for _, gateway := range []string{
		"abc/mch",
		"/mch",
		"ftp://gateway.example.test/mch",
		"https:///mch",
		"https://user:password@gateway.example.test/mch",
		"https://gateway.example.test/mch?redirect=/mch",
		"https://gateway.example.test/mch?",
		"https://gateway.example.test/mch#fragment/mch",
		"https://gateway.example.test/mch#",
		"https://gateway.example.test:bad/mch",
		"https://gateway.example.test:65536/mch",
	} {
		t.Run(gateway, func(t *testing.T) {
			body, err := common.Marshal(saveLianlianSettingsRequest{
				Env:        lianlianpay.EnvProd,
				Gateway:    gateway,
				MerchantID: "must-not-be-saved",
			})
			require.NoError(t, err)
			response := lianlianTestPost(t, router, "/option/lianlian/save", string(body))
			assert.Contains(t, response.Body.String(), `"success":false`)
			assert.Equal(t, "https://gateway.example.test/mch", setting.LianlianGateway)
			var stored model.Option
			require.NoError(t, env.db.Where(&model.Option{Key: "LianlianGateway"}).First(&stored).Error)
			assert.Equal(t, "https://gateway.example.test/mch", stored.Value)
		})
	}

	clearBody, err := common.Marshal(saveLianlianSettingsRequest{
		Enabled:           false,
		Env:               lianlianpay.EnvProd,
		Gateway:           setting.LianlianGateway,
		MerchantID:        setting.LianlianMchId,
		PlatformPublicKey: setting.LianlianPlatformPublicCert,
		BusiType:          setting.LianlianBusiType,
		RiskCategory:      setting.LianlianRiskCategory,
		ClearPrivateKey:   true,
	})
	require.NoError(t, err)
	recorder = lianlianTestPost(t, router, "/option/lianlian/save", string(clearBody))
	require.Contains(t, recorder.Body.String(), `"success":true`)
	assert.Contains(t, recorder.Body.String(), `"private_key_configured":false`)
	assert.Empty(t, setting.LianlianPrivateKey)

	options = httptest.NewRecorder()
	router.ServeHTTP(options, httptest.NewRequest(http.MethodGet, "/option", nil))
	assert.Contains(t, options.Body.String(), `"key":"LianlianPrivateKeyConfigured","value":"false"`)
	assert.Contains(t, options.Body.String(), `"key":"LianlianNotifyURL","value":"https://api.example.test/api/user/lianlian/notify"`)
}

func TestSaveLianlianSettingsBlocksIdentityChangeWithOpenOrders(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         "USR77NOCONFIGCHANGE",
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		CreateTime:      time.Now().Unix(),
		Status:          common.TopUpStatusPending,
	}).Error)
	privateKey, publicKey := newTestRSAKeyPEM(t)
	body, err := common.Marshal(saveLianlianSettingsRequest{
		Enabled:           true,
		Env:               setting.LianlianEnv,
		Gateway:           setting.LianlianGateway,
		MerchantID:        "202601010000000002",
		PrivateKey:        privateKey,
		PlatformPublicKey: publicKey,
		BusiType:          setting.LianlianBusiType,
		RiskCategory:      setting.LianlianRiskCategory,
	})
	require.NoError(t, err)

	recorder := lianlianTestPost(t, router, "/option/lianlian/save", string(body))
	assert.Contains(t, recorder.Body.String(), `"success":false`)
	assert.Equal(t, "2020042200284052", setting.LianlianMchId)
	assert.NotEqual(t, publicKey, setting.LianlianPlatformPublicCert)
}

func TestSaveLianlianSettingsProtectsLateCallbackWindow(t *testing.T) {
	now := time.Now().Unix()
	callbackWindowSeconds := int64(lianlianpay.CallbackRetryMinutes) * 60
	testCases := []struct {
		name        string
		expiredAgo  int64
		wantBlocked bool
	}{
		{
			name:        "expired order still inside callback retry window",
			expiredAgo:  lianlianOrderTTLSeconds + callbackWindowSeconds/2,
			wantBlocked: true,
		},
		{
			name:        "expired order outside callback retry window",
			expiredAgo:  lianlianOrderTTLSeconds + callbackWindowSeconds + 60,
			wantBlocked: false,
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
			router := lianlianTestRouter(lianlianTestUserID)
			oldOptions := common.OptionMap
			common.OptionMap = map[string]string{}
			t.Cleanup(func() { common.OptionMap = oldOptions })
			require.NoError(t, env.db.Create(&model.TopUp{
				UserId:          lianlianTestUserID,
				Amount:          1000,
				AmountUnit:      model.AmountUnitCNYCent,
				Money:           1000,
				TradeNo:         "USR77NOCALLBACKWINDOW" + strings.ToUpper(strings.ReplaceAll(tc.name, " ", "")),
				PaymentMethod:   lianlianpay.PayMethodAlipay,
				PaymentProvider: model.PaymentProviderLianlian,
				CreateTime:      now - tc.expiredAgo,
				Status:          common.TopUpStatusExpired,
			}).Error)

			nextMerchantID := "202601010000000099"
			body, err := common.Marshal(saveLianlianSettingsRequest{
				Enabled:           true,
				Env:               setting.LianlianEnv,
				Gateway:           setting.LianlianGateway,
				MerchantID:        nextMerchantID,
				PlatformPublicKey: setting.LianlianPlatformPublicCert,
				BusiType:          setting.LianlianBusiType,
				RiskCategory:      setting.LianlianRiskCategory,
			})
			require.NoError(t, err)

			recorder := lianlianTestPost(t, router, "/option/lianlian/save", string(body))
			if tc.wantBlocked {
				assert.Contains(t, recorder.Body.String(), "仍处于回调重试窗口")
				assert.NotEqual(t, nextMerchantID, setting.LianlianMchId)
				return
			}
			assert.Contains(t, recorder.Body.String(), `"success":true`)
			assert.Equal(t, nextMerchantID, setting.LianlianMchId)
		})
	}
}

func TestSaveLianlianSettingsBlocksPrivateKeyChangeWithOpenOrders(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         "USR77NOKEYCHANGE",
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		CreateTime:      time.Now().Unix(),
		Status:          common.TopUpStatusCreateUnknown,
	}).Error)
	newPrivateKey, _ := newTestRSAKeyPEM(t)
	body, err := common.Marshal(saveLianlianSettingsRequest{
		Enabled:           true,
		Env:               setting.LianlianEnv,
		Gateway:           setting.LianlianGateway,
		MerchantID:        setting.LianlianMchId,
		PrivateKey:        newPrivateKey,
		PlatformPublicKey: setting.LianlianPlatformPublicCert,
		BusiType:          setting.LianlianBusiType,
		RiskCategory:      setting.LianlianRiskCategory,
	})
	require.NoError(t, err)

	recorder := lianlianTestPost(t, router, "/option/lianlian/save", string(body))
	assert.Contains(t, recorder.Body.String(), "暂不能切换")
	assert.NotEqual(t, strings.TrimSpace(newPrivateKey), setting.LianlianPrivateKey)
}

func TestGenericOptionUpdateCannotBypassLianlianValidation(t *testing.T) {
	newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	originalMchID := setting.LianlianMchId

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(
		http.MethodPut,
		"/option",
		strings.NewReader(`{"key":"LianlianMchId","value":"bypass"}`),
	)
	request.Header.Set("Content-Type", "application/json")
	router.ServeHTTP(recorder, request)

	assert.Contains(t, recorder.Body.String(), `"success":false`)
	assert.Equal(t, originalMchID, setting.LianlianMchId)
}

func TestRequestLianlianPayRejectsGatewayWithoutMchSuffix(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	setting.LianlianGateway = "https://openapi.example.test"

	recorder := postLianlianPay(t, router, `{"amount":1000,"payment_method":"alipay"}`)
	assert.Contains(t, recorder.Body.String(), "支付服务暂时不可用")
	assert.Zero(t, env.requests)

	var orders []model.TopUp
	require.NoError(t, env.db.Find(&orders).Error)
	assert.Empty(t, orders)
}

func TestRequestLianlianPayRejectsNonHTTPSNotifyURL(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	operation_setting.CustomCallbackAddress = "http://api.example.test"

	recorder := postLianlianPay(t, router, `{"amount":1000,"payment_method":"alipay"}`)
	assert.Contains(t, recorder.Body.String(), "支付服务暂时不可用")
	assert.Zero(t, env.requests)

	var orders []model.TopUp
	require.NoError(t, env.db.Find(&orders).Error)
	assert.Empty(t, orders)
}

func TestLianlianNotifyCreditsQuotaAndIsIdempotent(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	tradeNo := "USR77NONOTIFY"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   "alipay",
		PaymentProvider: model.PaymentProviderLianlian,
		Status:          common.TopUpStatusPending,
	}).Error)
	body, signature := lianlianNotifyBody(t, env, tradeNo, "10.00")
	notify := func() *httptest.ResponseRecorder {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPost, "/lianlian/notify", strings.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set(lianlianpay.HeaderSignatureData, signature)
		router.ServeHTTP(recorder, request)
		return recorder
	}

	require.Equal(t, lianlianpay.SuccessResponse, notify().Body.String())
	user, err := model.GetUserById(lianlianTestUserID, false)
	require.NoError(t, err)
	assert.Equal(t, 1000+684932, user.Quota)
	order := model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, "LL2026101600PLAT", order.ProviderTradeNo)

	require.Equal(t, lianlianpay.SuccessResponse, notify().Body.String())
	user, err = model.GetUserById(lianlianTestUserID, false)
	require.NoError(t, err)
	assert.Equal(t, 1000+684932, user.Quota)
}

func TestLianlianNotifyUsesExchangeRateAtSettlement(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	tradeNo := "USR77NOEXCHANGERATE"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		Status:          common.TopUpStatusPending,
	}).Error)
	operation_setting.USDExchangeRate = 8

	body, signature := lianlianNotifyBody(t, env, tradeNo, "10.00")
	recorder := postLianlianNotify(t, router, body, signature)
	require.Equal(t, lianlianpay.SuccessResponse, recorder.Body.String())

	user, err := model.GetUserById(lianlianTestUserID, false)
	require.NoError(t, err)
	assert.Equal(t, 1000+625000, user.Quota)
}

func TestLianlianNotifyRejectsOrderWithoutAmountUnit(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	tradeNo := "USR77NOLEGACYUNIT"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		Status:          common.TopUpStatusPending,
	}).Error)
	operation_setting.USDExchangeRate = 8

	body, signature := lianlianNotifyBody(t, env, tradeNo, "10.00")
	recorder := postLianlianNotify(t, router, body, signature)
	require.Equal(t, lianlianpay.FailResponse, recorder.Body.String())

	user, err := model.GetUserById(lianlianTestUserID, false)
	require.NoError(t, err)
	assert.Equal(t, 1000, user.Quota)
	order := model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusPending, order.Status)
}

func TestLianlianNotifyRejectsInvalidRequests(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	tradeNo := "USR77NOINVALID"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   "alipay",
		PaymentProvider: model.PaymentProviderLianlian,
		Status:          common.TopUpStatusPending,
	}).Error)

	postSigned := func(body string, signature string) string {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPost, "/lianlian/notify", strings.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set(lianlianpay.HeaderSignatureData, signature)
		router.ServeHTTP(recorder, request)
		return recorder.Body.String()
	}

	validBody, validSignature := lianlianNotifyBody(t, env, tradeNo, "10.00")
	tampered := strings.Replace(validBody, `"10.00"`, `"9.99"`, 1)
	assert.Equal(t, lianlianpay.FailResponse, postSigned(tampered, validSignature))
	assert.Equal(t, lianlianpay.FailResponse, postSigned(validBody, "AAAA"))

	mismatchBody, mismatchSignature := lianlianNotifyBody(t, env, tradeNo, "9.99")
	assert.Equal(t, lianlianpay.FailResponse, postSigned(mismatchBody, mismatchSignature))
	order := model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusPending, order.Status)

	missingBody, missingSignature := lianlianNotifyBody(t, env, "USR77NOMISSING", "10.00")
	assert.Equal(t, lianlianpay.FailResponse, postSigned(missingBody, missingSignature))

	missingAmountBody := fmt.Sprintf(
		`{"mch_id":%q,"txn_seqno":%q,"result_pay":"SUCCESS","platform_txno":"LLNOAMOUNT","pay_method_infos":[{"pay_type":%q}]}`,
		setting.LianlianMchId,
		tradeNo,
		lianlianpay.PayTypeAlipayNative,
	)
	missingAmountSignature, err := lianlianpay.Sign(env.platformPrivKey, []byte(missingAmountBody))
	require.NoError(t, err)
	assert.Equal(t, lianlianpay.FailResponse, postSigned(missingAmountBody, missingAmountSignature))

	missingStatusBody := fmt.Sprintf(
		`{"mch_id":%q,"txn_seqno":%q,"order_amount":"10.00","platform_txno":"LLNOSTATUS","pay_method_infos":[{"pay_type":%q,"amount":"10.00"}]}`,
		setting.LianlianMchId,
		tradeNo,
		lianlianpay.PayTypeAlipayNative,
	)
	missingStatusSignature, err := lianlianpay.Sign(env.platformPrivKey, []byte(missingStatusBody))
	require.NoError(t, err)
	assert.Equal(t, lianlianpay.FailResponse, postSigned(missingStatusBody, missingStatusSignature))
}

func TestLianlianNotifyRequiresProviderTradeNo(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	tradeNo := "USR77NOPROVIDERTX"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		Status:          common.TopUpStatusPending,
	}).Error)

	body := fmt.Sprintf(
		`{"mch_id":%q,"txn_seqno":%q,"order_amount":"10.00","txn_status":"SUCCESS","pay_method_infos":[{"pay_type":%q,"amount":"10.00"}]}`,
		setting.LianlianMchId,
		tradeNo,
		lianlianpay.PayTypeAlipayNative,
	)
	signature, err := lianlianpay.Sign(env.platformPrivKey, []byte(body))
	require.NoError(t, err)

	recorder := postLianlianNotify(t, router, body, signature)
	assert.Equal(t, lianlianpay.FailResponse, recorder.Body.String())
	assert.Equal(t, common.TopUpStatusPending, model.GetTopUpByTradeNo(tradeNo).Status)
	user, err := model.GetUserById(lianlianTestUserID, false)
	require.NoError(t, err)
	assert.Equal(t, 1000, user.Quota)
}

func TestLianlianNotifyRejectsMerchantMismatch(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	tradeNo := "USR77NOMCHMISMATCH"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		Status:          common.TopUpStatusPending,
	}).Error)

	body, signature := lianlianNotifyBodyFor(
		t,
		env,
		tradeNo,
		"10.00",
		"another-merchant",
		lianlianpay.PayTypeAlipayNative,
	)
	recorder := postLianlianNotify(t, router, body, signature)

	assert.Equal(t, lianlianpay.FailResponse, recorder.Body.String())
	order := model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusPending, order.Status)
}

func TestLianlianNotifyRejectsPaymentMethodMismatch(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	tradeNo := "USR77NOPAYMETHODMISMATCH"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		Status:          common.TopUpStatusPending,
	}).Error)

	body, signature := lianlianNotifyBodyFor(
		t,
		env,
		tradeNo,
		"10.00",
		setting.LianlianMchId,
		lianlianpay.PayTypeWechatNative,
	)
	recorder := postLianlianNotify(t, router, body, signature)

	assert.Equal(t, lianlianpay.FailResponse, recorder.Body.String())
	order := model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusPending, order.Status)
}

func TestLianlianNotifySettlesAfterTopUpDisabled(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	tradeNo := "USR77NODISABLED"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   "alipay",
		PaymentProvider: model.PaymentProviderLianlian,
		Status:          common.TopUpStatusPending,
	}).Error)

	body, signature := lianlianNotifyBody(t, env, tradeNo, "10.00")
	setting.LianlianEnabled = false

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/lianlian/notify", strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set(lianlianpay.HeaderSignatureData, signature)
	router.ServeHTTP(recorder, request)
	assert.Equal(t, lianlianpay.SuccessResponse, recorder.Body.String())
	order := model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusSuccess, order.Status)
}

func TestLianlianNotifyCanSettleRecoverableOrderStates(t *testing.T) {
	for _, initialStatus := range []string{
		common.TopUpStatusCreateUnknown,
		common.TopUpStatusFailed,
		common.TopUpStatusExpired,
		common.TopUpStatusCancelled,
	} {
		t.Run(initialStatus, func(t *testing.T) {
			env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
			router := lianlianTestRouter(lianlianTestUserID)
			tradeNo := "USR77NORECOVER" + strings.ToUpper(initialStatus)
			require.NoError(t, env.db.Create(&model.TopUp{
				UserId:          lianlianTestUserID,
				Amount:          1000,
				AmountUnit:      model.AmountUnitCNYCent,
				Money:           1000,
				TradeNo:         tradeNo,
				PaymentMethod:   lianlianpay.PayMethodAlipay,
				PaymentProvider: model.PaymentProviderLianlian,
				Status:          initialStatus,
			}).Error)

			body, signature := lianlianNotifyBody(t, env, tradeNo, "10.00")
			recorder := postLianlianNotify(t, router, body, signature)
			assert.Equal(t, lianlianpay.SuccessResponse, recorder.Body.String())

			order := model.GetTopUpByTradeNo(tradeNo)
			require.NotNil(t, order)
			assert.Equal(t, common.TopUpStatusSuccess, order.Status)
		})
	}
}

func TestGetLianlianOrderOnlyReturnsOwnOrders(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	require.NoError(t, env.db.Create(&model.User{
		Id:       lianlianTestUserID + 1,
		Username: "other_lianlian_user",
		AffCode:  "other-lianlian-aff",
		Status:   common.UserStatusEnabled,
	}).Error)
	tradeNo := "USR77NOOTHER"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   "alipay",
		PaymentProvider: model.PaymentProviderLianlian,
		Status:          common.TopUpStatusPending,
	}).Error)

	get := func(userId int) string {
		recorder := httptest.NewRecorder()
		router := lianlianTestRouter(userId)
		router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/lianlian/order/"+tradeNo, nil))
		return recorder.Body.String()
	}

	assert.Contains(t, get(lianlianTestUserID), `"message":"success"`)
	assert.Contains(t, get(lianlianTestUserID+1), "订单不存在")

	cancel := httptest.NewRecorder()
	lianlianTestRouter(lianlianTestUserID+1).
		ServeHTTP(cancel, httptest.NewRequest(http.MethodPost, "/lianlian/order/"+tradeNo+"/cancel", nil))
	assert.Contains(t, cancel.Body.String(), "订单不存在")
	assert.Equal(t, common.TopUpStatusPending, model.GetTopUpByTradeNo(tradeNo).Status)
}

func TestCancelLianlianOrderBlocksPayment(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	tradeNo := "USR77NOCANCEL"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		CreateTime:      time.Now().Unix(),
		Status:          common.TopUpStatusPending,
	}).Error)

	status := httptest.NewRecorder()
	router.ServeHTTP(status, httptest.NewRequest(http.MethodGet, "/lianlian/order/"+tradeNo, nil))
	assert.Contains(t, status.Body.String(), `"status":"pending"`)
	assert.Contains(t, status.Body.String(), `"can_pay":true`)

	cancel := httptest.NewRecorder()
	router.ServeHTTP(cancel, httptest.NewRequest(http.MethodPost, "/lianlian/order/"+tradeNo+"/cancel", nil))
	assert.Contains(t, cancel.Body.String(), `"message":"success"`)
	assert.Contains(t, cancel.Body.String(), `"status":"cancelled"`)
	assert.Equal(t, common.TopUpStatusCancelled, model.GetTopUpByTradeNo(tradeNo).Status)
	assert.Zero(t, env.requests)

	status = httptest.NewRecorder()
	router.ServeHTTP(status, httptest.NewRequest(http.MethodGet, "/lianlian/order/"+tradeNo, nil))
	assert.Contains(t, status.Body.String(), `"status":"cancelled"`)
	assert.Contains(t, status.Body.String(), `"can_pay":false`)
	assert.Contains(t, status.Body.String(), "订单已取消，请重新创建订单")

	cancel = httptest.NewRecorder()
	router.ServeHTTP(cancel, httptest.NewRequest(http.MethodPost, "/lianlian/order/"+tradeNo+"/cancel", nil))
	assert.Contains(t, cancel.Body.String(), `"message":"success"`)
	assert.Contains(t, cancel.Body.String(), `"status":"cancelled"`)
}

func TestCancelLianlianOrderCancelsCreateUnknownAndLatePaymentSettles(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	tradeNo := "USR77NOCANCELUNKNOWN"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		CreateTime:      time.Now().Unix(),
		Status:          common.TopUpStatusCreateUnknown,
	}).Error)

	cancel := httptest.NewRecorder()
	router.ServeHTTP(cancel, httptest.NewRequest(http.MethodPost, "/lianlian/order/"+tradeNo+"/cancel", nil))
	assert.Contains(t, cancel.Body.String(), `"message":"success"`)
	assert.Contains(t, cancel.Body.String(), `"status":"cancelled"`)

	order := model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusCancelled, order.Status)

	body, signature := lianlianNotifyBody(t, env, tradeNo, "10.00")
	notify := postLianlianNotify(t, router, body, signature)
	assert.Equal(t, lianlianpay.SuccessResponse, notify.Body.String())

	order = model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusSuccess, order.Status)
}

func TestCancelLianlianOrderCannotOverwritePaidOrder(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	tradeNo := "USR77NOPAIDCANCEL"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		CreateTime:      time.Now().Unix(),
		Status:          common.TopUpStatusSuccess,
	}).Error)

	cancel := httptest.NewRecorder()
	router.ServeHTTP(cancel, httptest.NewRequest(http.MethodPost, "/lianlian/order/"+tradeNo+"/cancel", nil))
	assert.Contains(t, cancel.Body.String(), `"message":"error"`)
	assert.Equal(t, common.TopUpStatusSuccess, model.GetTopUpByTradeNo(tradeNo).Status)
}

func TestLianlianOrderExpiresAfterTTL(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	createdAt := time.Now().Add(-time.Duration(lianlianOrderTTLSeconds+1) * time.Second).Unix()

	for _, status := range []string{
		common.TopUpStatusCreateUnknown,
		common.TopUpStatusPending,
		common.TopUpStatusCancelled,
	} {
		t.Run(status, func(t *testing.T) {
			tradeNo := "USR77NOEXPIRE" + strings.ToUpper(status)
			require.NoError(t, env.db.Create(&model.TopUp{
				UserId:          lianlianTestUserID,
				Amount:          1000,
				AmountUnit:      model.AmountUnitCNYCent,
				Money:           1000,
				TradeNo:         tradeNo,
				PaymentMethod:   lianlianpay.PayMethodAlipay,
				PaymentProvider: model.PaymentProviderLianlian,
				CreateTime:      createdAt,
				Status:          status,
			}).Error)

			recorder := httptest.NewRecorder()
			router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/lianlian/order/"+tradeNo, nil))

			assert.Contains(t, recorder.Body.String(), `"status":"expired"`)
			assert.Contains(t, recorder.Body.String(), `"can_pay":false`)
			assert.Equal(t, common.TopUpStatusExpired, model.GetTopUpByTradeNo(tradeNo).Status)
		})
	}
}

func TestCancelLianlianOrderRejectsExpiredOrder(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	tradeNo := "USR77NOCANCELEXPIRED"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		CreateTime:      time.Now().Add(-time.Duration(lianlianOrderTTLSeconds+1) * time.Second).Unix(),
		Status:          common.TopUpStatusPending,
	}).Error)

	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/lianlian/order/"+tradeNo+"/cancel", nil))

	assert.Contains(t, recorder.Body.String(), `"message":"error"`)
	assert.Equal(t, common.TopUpStatusExpired, model.GetTopUpByTradeNo(tradeNo).Status)
}

func TestCancelLianlianOrderRejectsDifferentUser(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	tradeNo := "USR77NOOWNERCANCEL"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		OperatorUserId:  lianlianTestUserID + 1,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		CreateTime:      time.Now().Unix(),
		Status:          common.TopUpStatusPending,
	}).Error)

	recorder := httptest.NewRecorder()
	lianlianTestRouter(lianlianTestUserID+1).
		ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/lianlian/order/"+tradeNo+"/cancel", nil))

	assert.Contains(t, recorder.Body.String(), "订单不存在")
	assert.Equal(t, common.TopUpStatusPending, model.GetTopUpByTradeNo(tradeNo).Status)
}

func TestRequestLianlianPaySkipsWalletCapacityThatWouldOverflow(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	router := lianlianTestRouter(lianlianTestUserID)
	require.NoError(t, env.db.Model(&model.User{}).
		Where("id = ?", lianlianTestUserID).
		Update("quota", common.MaxWalletQuota-100_000).Error)

	recorder := postLianlianPay(t, router, `{"amount":2000,"payment_method":"alipay"}`)
	assert.Contains(t, recorder.Body.String(), "Top-up quota limit exceeded")
	assert.Zero(t, env.requests)
}

func TestCompleteLianlianOrderCreationDoesNotOverwriteSettlementStatus(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	tradeNo := "USR77NOSETTLEMENTRACE"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		Status:          common.TopUpStatusSuccess,
	}).Error)

	completed, err := model.CompleteLianlianOrderCreation(tradeNo, "LLRACE1", "https://qr.alipay.com/race")
	require.NoError(t, err)
	assert.Equal(t, common.TopUpStatusSuccess, completed.Status)
	order := model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusSuccess, order.Status)
	assert.Equal(t, "LLRACE1", order.ProviderTradeNo)
	_, err = model.CompleteLianlianOrderCreation(tradeNo, "LLRACE2", "https://qr.alipay.com/other")
	assert.ErrorIs(t, err, model.ErrLianlianProviderTradeNoMismatch)
	order = model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, "LLRACE1", order.ProviderTradeNo)
	assert.Equal(t, "https://qr.alipay.com/race", order.LianlianQRCode)
}

func TestManualCompleteLianlianTopUpUsesAmountCents(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	tradeNo := "USR77NOMANUAL"
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		Status:          common.TopUpStatusPending,
	}).Error)

	require.NoError(t, model.ManualCompleteTopUp(tradeNo, "127.0.0.1"))
	user, err := model.GetUserById(lianlianTestUserID, false)
	require.NoError(t, err)
	assert.Equal(t, 1000+684932, user.Quota)

	var topUpLog model.Log
	require.NoError(t, model.LOG_DB.Order("id desc").First(&topUpLog).Error)
	assert.Contains(t, topUpLog.Content, "payment amount: 10.000000")
}

func TestReconcileLianlianTopUpsSettlesPaidPendingOrder(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	tradeNo := "USR77NORECONCILE"
	env.queryResponse = fmt.Sprintf(
		`{"ret_code":"0000","ret_msg":"成功","mch_id":%q,"pay_type":"ALIPAY_NATIVE","txn_seqno":%q,"platform_txno":"LLRECON1","order_amount":"10.00","txn_status":"SUCCESS","pay_method_infos":[{"pay_type":"ALIPAY_NATIVE","amount":"10.00"}]}`,
		setting.LianlianMchId,
		tradeNo,
	)
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		CreateTime:      time.Now().Add(-10 * time.Minute).Unix(),
		Status:          common.TopUpStatusPending,
	}).Error)

	summary, err := ReconcileLianlianTopUpsOnce(context.Background())
	require.NoError(t, err)
	assert.Equal(t, 1, summary.Scanned)
	assert.Equal(t, 1, summary.Settled)
	assert.Equal(t, 0, summary.Failed)
	assert.Equal(t, "/query"+lianlianpay.OrderQueryPath, env.lastPath)

	order := model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusSuccess, order.Status)
	assert.Equal(t, "LLRECON1", order.ProviderTradeNo)
	user, err := model.GetUserById(lianlianTestUserID, false)
	require.NoError(t, err)
	assert.Equal(t, 1000+684932, user.Quota)
}

func TestReconcileLianlianTopUpsSettlesPaidCancelledOrder(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	tradeNo := "USR77NOPAIDCANCELLED"
	env.queryResponse = fmt.Sprintf(
		`{"ret_code":"0000","ret_msg":"成功","mch_id":%q,"pay_type":"ALIPAY_NATIVE","txn_seqno":%q,"platform_txno":"LLCANCELLEDPAID","order_amount":"10.00","txn_status":"SUCCESS","pay_method_infos":[{"pay_type":"ALIPAY_NATIVE","amount":"10.00"}]}`,
		setting.LianlianMchId,
		tradeNo,
	)
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		CreateTime:      time.Now().Add(-10 * time.Minute).Unix(),
		Status:          common.TopUpStatusCancelled,
	}).Error)

	summary, err := ReconcileLianlianTopUpsOnce(context.Background())
	require.NoError(t, err)
	assert.Equal(t, 1, summary.Settled)

	order := model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusSuccess, order.Status)
	assert.Equal(t, "LLCANCELLEDPAID", order.ProviderTradeNo)
}

func TestReconcileLianlianTopUpsExpiresCancelledOrder(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	tradeNo := "USR77NOEXPIREDCANCEL"
	env.queryResponse = fmt.Sprintf(
		`{"ret_code":"2003","ret_msg":"订单已过期","mch_id":%q,"txn_seqno":%q}`,
		setting.LianlianMchId,
		tradeNo,
	)
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		CreateTime:      time.Now().Add(-10 * time.Minute).Unix(),
		Status:          common.TopUpStatusCancelled,
	}).Error)

	summary, err := ReconcileLianlianTopUpsOnce(context.Background())
	require.NoError(t, err)
	assert.Equal(t, 1, summary.Closed)

	order := model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusExpired, order.Status)
}

func TestReconcileLianlianTopUpsExpiresUnpaidOrderAfterTTL(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	tradeNo := "USR77NOLOCALEXPIRY"
	env.queryResponse = fmt.Sprintf(
		`{"ret_code":"0000","ret_msg":"成功","mch_id":%q,"pay_type":"ALIPAY_NATIVE","txn_seqno":%q,"txn_status":"PROCESSING"}`,
		setting.LianlianMchId,
		tradeNo,
	)
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		CreateTime:      time.Now().Add(-time.Duration(lianlianOrderTTLSeconds+1) * time.Second).Unix(),
		Status:          common.TopUpStatusCancelled,
	}).Error)

	summary, err := ReconcileLianlianTopUpsOnce(context.Background())
	require.NoError(t, err)
	assert.Equal(t, 1, summary.Closed)

	order := model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusExpired, order.Status)
}

func TestReconcileLianlianTopUpsClosesTerminalOrders(t *testing.T) {
	testCases := []struct {
		name           string
		tradeSuffix    string
		queryResponse  string
		expectedStatus string
	}{
		{
			name:           "payment failure without amount",
			tradeSuffix:    "FAILED",
			queryResponse:  `{"ret_code":"0000","ret_msg":"成功","mch_id":%q,"pay_type":"ALIPAY_NATIVE","txn_seqno":%q,"platform_txno":"LLFAILED","txn_status":"FAILURE"}`,
			expectedStatus: common.TopUpStatusFailed,
		},
		{
			name:           "provider cancelled",
			tradeSuffix:    "CANCEL",
			queryResponse:  `{"ret_code":"0000","ret_msg":"成功","mch_id":%q,"pay_type":"ALIPAY_NATIVE","txn_seqno":%q,"platform_txno":"LLCANCEL","txn_status":"CANCEL"}`,
			expectedStatus: common.TopUpStatusExpired,
		},
		{
			name:           "provider expired",
			tradeSuffix:    "EXPIRED",
			queryResponse:  `{"ret_code":"2003","ret_msg":"订单已过期","mch_id":%q,"txn_seqno":%q}`,
			expectedStatus: common.TopUpStatusExpired,
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
			tradeNo := "USR77NOTERM" + tc.tradeSuffix
			env.queryResponse = fmt.Sprintf(tc.queryResponse, setting.LianlianMchId, tradeNo)
			require.NoError(t, env.db.Create(&model.TopUp{
				UserId:          lianlianTestUserID,
				Amount:          1000,
				AmountUnit:      model.AmountUnitCNYCent,
				Money:           1000,
				TradeNo:         tradeNo,
				PaymentMethod:   lianlianpay.PayMethodAlipay,
				PaymentProvider: model.PaymentProviderLianlian,
				CreateTime:      time.Now().Add(-10 * time.Minute).Unix(),
				Status:          common.TopUpStatusPending,
			}).Error)

			summary, err := ReconcileLianlianTopUpsOnce(context.Background())
			require.NoError(t, err)
			assert.Equal(t, 1, summary.Scanned)
			assert.Equal(t, 1, summary.Closed)
			assert.Zero(t, summary.Failed)
			order := model.GetTopUpByTradeNo(tradeNo)
			require.NotNil(t, order)
			assert.Equal(t, tc.expectedStatus, order.Status)
		})
	}
}

func TestReconcileLianlianTopUpsReportsPerOrderFailures(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	tradeNo := "USR77NORECONCILEFAILURE"
	env.queryResponse = fmt.Sprintf(
		`{"ret_code":"0000","ret_msg":"成功","mch_id":"different-merchant","txn_seqno":%q,"txn_status":"SUCCESS"}`,
		tradeNo,
	)
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		CreateTime:      time.Now().Add(-10 * time.Minute).Unix(),
		Status:          common.TopUpStatusPending,
	}).Error)

	summary, err := ReconcileLianlianTopUpsOnce(context.Background())
	require.Error(t, err)
	assert.Equal(t, 1, summary.Scanned)
	assert.Equal(t, 1, summary.Failed)
}

func TestReconcileLianlianTopUpsRequiresProviderTradeNo(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	tradeNo := "USR77NORECONCILENOTX"
	env.queryResponse = fmt.Sprintf(
		`{"ret_code":"0000","ret_msg":"成功","mch_id":%q,"pay_type":"ALIPAY_NATIVE","txn_seqno":%q,"order_amount":"10.00","txn_status":"SUCCESS","pay_method_infos":[{"pay_type":"ALIPAY_NATIVE","amount":"10.00"}]}`,
		setting.LianlianMchId,
		tradeNo,
	)
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		CreateTime:      time.Now().Add(-10 * time.Minute).Unix(),
		Status:          common.TopUpStatusPending,
	}).Error)

	summary, err := ReconcileLianlianTopUpsOnce(context.Background())
	require.Error(t, err)
	assert.Equal(t, 1, summary.Failed)
	assert.Equal(t, common.TopUpStatusPending, model.GetTopUpByTradeNo(tradeNo).Status)
}

func TestReconcileLianlianTopUpsQueriesOrdersOlderThanLookback(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	tradeNo := "USR77NOOLDORDER"
	env.queryResponse = fmt.Sprintf(
		`{"ret_code":"0000","ret_msg":"成功","mch_id":%q,"pay_type":"ALIPAY_NATIVE","txn_seqno":%q,"platform_txno":"LLOLD","order_amount":"10.00","txn_status":"SUCCESS","pay_method_infos":[{"pay_type":"ALIPAY_NATIVE","amount":"10.00"}]}`,
		setting.LianlianMchId,
		tradeNo,
	)
	require.NoError(t, env.db.Create(&model.TopUp{
		UserId:          lianlianTestUserID,
		Amount:          1000,
		AmountUnit:      model.AmountUnitCNYCent,
		Money:           1000,
		TradeNo:         tradeNo,
		PaymentMethod:   lianlianpay.PayMethodAlipay,
		PaymentProvider: model.PaymentProviderLianlian,
		CreateTime:      time.Now().Add(-48 * time.Hour).Unix(),
		Status:          common.TopUpStatusPending,
	}).Error)

	summary, err := ReconcileLianlianTopUpsOnce(context.Background())
	require.NoError(t, err)
	assert.Equal(t, 1, summary.Scanned)
	assert.Equal(t, 1, summary.Settled)
	order := model.GetTopUpByTradeNo(tradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusSuccess, order.Status)
}

func TestReconcileLianlianTopUpsDoesNotStarveAfterFirstBatch(t *testing.T) {
	env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
	tradeNos := make([]string, 0, lianlianReconcileBatchSize+1)
	for i := 0; i <= lianlianReconcileBatchSize; i++ {
		tradeNo := fmt.Sprintf("USR77NOSTARVE%02d", i)
		tradeNos = append(tradeNos, tradeNo)
		require.NoError(t, env.db.Create(&model.TopUp{
			UserId:          lianlianTestUserID,
			Amount:          1000,
			AmountUnit:      model.AmountUnitCNYCent,
			Money:           1000,
			TradeNo:         tradeNo,
			PaymentMethod:   lianlianpay.PayMethodAlipay,
			PaymentProvider: model.PaymentProviderLianlian,
			CreateTime:      time.Now().Add(-10 * time.Minute).Unix(),
			Status:          common.TopUpStatusPending,
		}).Error)
		env.queryResponses[tradeNo] = fmt.Sprintf(
			`{"ret_code":"0000","ret_msg":"成功","mch_id":%q,"txn_seqno":%q,"txn_status":"PROCESSING"}`,
			setting.LianlianMchId,
			tradeNo,
		)
	}
	paidTradeNo := tradeNos[len(tradeNos)-1]
	env.queryResponses[paidTradeNo] = fmt.Sprintf(
		`{"ret_code":"0000","ret_msg":"成功","mch_id":%q,"pay_type":"ALIPAY_NATIVE","txn_seqno":%q,"platform_txno":"LLLAST","order_amount":"10.00","txn_status":"SUCCESS","pay_method_infos":[{"pay_type":"ALIPAY_NATIVE","amount":"10.00"}]}`,
		setting.LianlianMchId,
		paidTradeNo,
	)

	summary, err := ReconcileLianlianTopUpsOnce(context.Background())
	require.NoError(t, err)
	assert.Equal(t, lianlianReconcileBatchSize+1, summary.Scanned)
	assert.Equal(t, 1, summary.Settled)
	assert.Equal(t, lianlianReconcileBatchSize, summary.Skipped)

	order := model.GetTopUpByTradeNo(paidTradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusSuccess, order.Status)
}

func TestLianlianTeamTopUp(t *testing.T) {
	for _, kind := range []string{"sqlite", "mysql", "postgres"} {
		t.Run(kind, func(t *testing.T) {
			dsn := os.Getenv("TEST_" + strings.ToUpper(kind) + "_DSN")
			if kind != "sqlite" && dsn == "" {
				t.Skip("local database DSN required")
			}
			gatewayResponse := strings.Replace(lianlianTestCreatePayResponse, "LL20261016001", "LL2026101600PLAT", 1)
			env := newLianlianDatabaseTestEnv(t, gatewayResponse, kind, dsn)
			// Production settings are normalized by the settings save endpoint.
			setting.LianlianPrivateKey = strings.TrimSpace(setting.LianlianPrivateKey)
			setting.LianlianPlatformPublicCert = strings.TrimSpace(setting.LianlianPlatformPublicCert)
			setting.LianlianTeamTopUpEnabled = true
			t.Setenv("BILLING_TEAM_TOPUP_ENABLED", "false")
			require.NoError(t, env.db.Create(&[]model.User{
				{Id: 78, Username: "team_wallet", AffCode: "team-wallet", Group: "team", Status: common.UserStatusEnabled},
				{Id: 79, Username: "other_wallet", AffCode: "other-wallet", Group: "team", Status: common.UserStatusEnabled},
				{Id: 80, Username: "team_member", AffCode: "team-member", Status: common.UserStatusEnabled},
				{Id: 81, Username: "administrator", AffCode: "administrator", Role: common.RoleAdminUser, Status: common.UserStatusEnabled},
			}).Error)
			require.NoError(t, env.db.Create(&[]model.BillingUnit{
				{Id: 8, Name: "Team", OwnerUserId: 77, PayerUserId: 78},
				{Id: 9, Name: "Other team", OwnerUserId: 77, PayerUserId: 79},
			}).Error)
			require.NoError(t, env.db.Create(&model.BillingUnitMember{UserId: 80, BillingUnitId: 8}).Error)
			require.NoError(t, common.UpdateTopupGroupRatioByJSONString(`{"default":1,"team":0.8}`))
			owner := lianlianTestRouter(77)
			admin := lianlianTestRouter(81, common.RoleAdminUser)
			member := lianlianTestRouter(80)
			outsider := lianlianTestRouter(79)
			const body = `{"amount_cents":730,"payment_method":"alipay","request_id":"shared-key","billing_unit_id":9,"user_id":80,"operator_user_id":80}`
			const base = "/billing-units/8/lianlian"

			quote := lianlianTestPost(t, owner, base+"/amount", body)
			require.Contains(t, quote.Body.String(), `"amount_cents":584`)
			personal := lianlianTestPost(t, owner, "/lianlian/pay", body)
			require.Contains(t, personal.Body.String(), `"payable_amount_cents":730`)
			created := lianlianTestPost(t, owner, base+"/pay", body)
			require.Contains(t, created.Body.String(), `"payable_amount_cents":584`)
			order, err := model.GetLianlianTopUpByRequestID(78, "shared-key")
			require.NoError(t, err)
			require.NotNil(t, order)
			assert.Equal(t, 8, order.BillingUnitId)
			assert.Equal(t, 77, order.OperatorUserId)
			personalOrder, err := model.GetLianlianTopUpByRequestID(77, "shared-key")
			require.NoError(t, err)
			require.NotNil(t, personalOrder)
			assert.Zero(t, personalOrder.BillingUnitId)
			assert.NotEqual(t, personalOrder.TradeNo, order.TradeNo)
			var upstream struct {
				UserID   string `json:"user_id"`
				RiskItem string `json:"risk_item"`
			}
			require.NoError(t, common.Unmarshal(env.lastBody, &upstream))
			assert.Equal(t, "77", upstream.UserID)
			assert.Contains(t, upstream.RiskItem, `"user_info_mercht_userlogin":"lianlian_topup_user"`)
			assert.NotContains(t, upstream.RiskItem, "team_wallet")

			// Retries from another authorized operator share the wallet's key,
			// preserving the original operator and avoiding a second provider order.
			memberQuote := lianlianTestPost(t, member, base+"/amount", body)
			assert.Contains(t, memberQuote.Body.String(), `"amount_cents":584`)
			memberReplay := lianlianTestPost(t, member, base+"/pay", body)
			assert.Contains(t, memberReplay.Body.String(), "LIANLIAN_IDEMPOTENCY_CONFLICT")
			assert.NotContains(t, memberReplay.Body.String(), order.TradeNo)
			for _, method := range []string{http.MethodGet, http.MethodPost} {
				path := base + "/order/" + order.TradeNo
				if method == http.MethodPost {
					path += "/cancel"
				}
				response := httptest.NewRecorder()
				member.ServeHTTP(response, httptest.NewRequest(method, path, nil))
				assert.Contains(t, response.Body.String(), "订单不存在")
			}
			requests := env.requests
			for _, router := range []*gin.Engine{owner, admin} {
				replay := lianlianTestPost(t, router, base+"/pay", body)
				assert.Contains(t, replay.Body.String(), order.TradeNo)
			}
			conflict := lianlianTestPost(t, owner, base+"/pay", strings.Replace(body, "730", "731", 1))
			assert.Contains(t, conflict.Body.String(), "LIANLIAN_IDEMPOTENCY_CONFLICT")
			// Even an inconsistent historical row must not cross billing scopes.
			require.NoError(t, env.db.Model(order).Update("billing_unit_id", 9).Error)
			conflict = lianlianTestPost(t, owner, base+"/pay", body)
			assert.Contains(t, conflict.Body.String(), "LIANLIAN_IDEMPOTENCY_CONFLICT")
			require.NoError(t, env.db.Model(order).Update("billing_unit_id", 8).Error)
			assert.Equal(t, requests, env.requests)

			orderPath := base + "/order/" + order.TradeNo
			for _, tc := range []struct{ method, path string }{
				{http.MethodPost, base + "/amount"},
				{http.MethodPost, base + "/pay"},
				{http.MethodGet, orderPath},
				{http.MethodPost, orderPath + "/cancel"},
			} {
				recorder := httptest.NewRecorder()
				outsider.ServeHTTP(recorder, httptest.NewRequest(tc.method, tc.path, strings.NewReader(body)))
				assert.Equal(t, http.StatusNotFound, recorder.Code, tc.path)
			}
			for _, path := range []string{
				"/lianlian/order/" + order.TradeNo,
				strings.Replace(orderPath, "/8/", "/9/", 1),
				base + "/order/" + personalOrder.TradeNo,
			} {
				for _, method := range []string{http.MethodGet, http.MethodPost} {
					requestPath := path
					if method == http.MethodPost {
						requestPath += "/cancel"
					}
					recorder := httptest.NewRecorder()
					owner.ServeHTTP(recorder, httptest.NewRequest(method, requestPath, nil))
					assert.Contains(t, recorder.Body.String(), "订单不存在")
					assert.NotContains(t, recorder.Body.String(), "qr.alipay.com")
				}
			}
			for _, amount := range []string{"0", "-1", "9223372036854775807"} {
				for _, endpoint := range []string{"/amount", "/pay"} {
					invalid := lianlianTestPost(t, owner, base+endpoint, `{"amount_cents":`+amount+`,"payment_method":"alipay","request_id":"invalid"}`)
					assert.Contains(t, invalid.Body.String(), `"message":"error"`)
				}
			}
			require.NoError(t, env.db.Model(&model.User{}).Where("id = ?", 78).Update("quota", common.MaxWalletQuota).Error)
			for _, endpoint := range []string{"/amount", "/pay"} {
				full := lianlianTestPost(t, owner, base+endpoint, strings.Replace(body, "shared-key", "full-wallet", 1))
				assert.Contains(t, full.Body.String(), `"message":"error"`)
			}
			require.NoError(t, env.db.Model(&model.User{}).Where("id = ?", 78).Update("quota", 0).Error)
			assert.Equal(t, requests, env.requests)

			// Disabling member payments leaves manager access and existing orders intact.
			setting.LianlianTeamTopUpEnabled = false
			t.Setenv("BILLING_TEAM_TOPUP_ENABLED", "true")
			for _, endpoint := range []string{"/amount", "/pay"} {
				blocked := lianlianTestPost(t, member, base+endpoint, body)
				assert.Equal(t, http.StatusForbidden, blocked.Code)
			}
			query := httptest.NewRecorder()
			admin.ServeHTTP(query, httptest.NewRequest(http.MethodGet, orderPath, nil))
			assert.Contains(t, query.Body.String(), `"can_pay":true`)
			cancelled := lianlianTestPost(t, admin, orderPath+"/cancel", "")
			require.Contains(t, cancelled.Body.String(), `"status":"cancelled"`)
			require.NoError(t, env.db.Model(order).Update("create_time", time.Now().Add(-20*time.Minute).Unix()).Error)
			query = httptest.NewRecorder()
			owner.ServeHTTP(query, httptest.NewRequest(http.MethodGet, orderPath, nil))
			assert.Contains(t, query.Body.String(), `"status":"expired"`)
			assert.Contains(t, query.Body.String(), `"can_pay":false`)
			notifyBody, signature := lianlianNotifyBody(t, env, order.TradeNo, "7.30")
			assert.Equal(t, lianlianpay.FailResponse, postLianlianNotify(t, owner, notifyBody, signature).Body.String())
			notifyBody, signature = lianlianNotifyBody(t, env, order.TradeNo, "5.84")
			for range 2 {
				assert.Equal(t, lianlianpay.SuccessResponse, postLianlianNotify(t, owner, notifyBody, signature).Body.String())
			}
			var payer, operator model.User
			require.NoError(t, env.db.First(&payer, 78).Error)
			require.NoError(t, env.db.First(&operator, 77).Error)
			assert.Equal(t, 500000, payer.Quota)
			assert.Equal(t, 1000, operator.Quota)

			var audits []model.AuditLog
			require.NoError(t, model.LOG_DB.Order("id").Find(&audits).Error)
			require.Len(t, audits, 2)
			assert.Equal(t, "billing_team.lianlian.create", audits[0].Action)
			assert.Equal(t, 77, audits[0].UserId)
			assert.Equal(t, "billing_team.lianlian.cancel", audits[1].Action)
			assert.Equal(t, 81, audits[1].UserId)
			for _, audit := range audits {
				require.NotNil(t, audit.Other.Op)
				encoded, err := common.Marshal(audit.Other.Op.Params)
				require.NoError(t, err)
				var params struct {
					UnitID     int    `json:"unit_id"`
					PayerID    int    `json:"payer_user_id"`
					OperatorID int    `json:"operator_user_id"`
					TradeNo    string `json:"trade_no"`
				}
				require.NoError(t, common.Unmarshal(encoded, &params))
				assert.Equal(t, 8, params.UnitID)
				assert.Equal(t, 78, params.PayerID)
				assert.Equal(t, audit.UserId, params.OperatorID)
				assert.Equal(t, order.TradeNo, params.TradeNo)
			}
			var logs []model.Log
			require.NoError(t, model.LOG_DB.Where("user_id = ? AND type = ?", 78, model.LogTypeTopup).Find(&logs).Error)
			require.Len(t, logs, 1)
			assert.Contains(t, logs[0].Content, "团队 ID: 8，操作人 ID: 77，入账账户 ID: 78")
			assert.Contains(t, logs[0].Content, order.TradeNo)

			require.NoError(t, env.db.Create(&model.TopUp{UserId: 78, BillingUnitId: 8, Amount: 3, Money: 3, TradeNo: "team-epay", PaymentProvider: model.PaymentProviderEpay}).Error)
			history := httptest.NewRecorder()
			owner.ServeHTTP(history, httptest.NewRequest(http.MethodGet, "/billing-units/8/topups", nil))
			var listing struct {
				Data struct {
					Items []model.TopUp `json:"items"`
					Total int           `json:"total"`
				} `json:"data"`
			}
			require.NoError(t, common.Unmarshal(history.Body.Bytes(), &listing))
			require.Equal(t, 2, listing.Data.Total)
			require.Len(t, listing.Data.Items, 2)
			assert.Equal(t, float64(3), listing.Data.Items[0].Money)
			assert.Equal(t, 5.84, listing.Data.Items[1].Money)
			assert.Equal(t, model.AmountUnitCNYCent, listing.Data.Items[1].AmountUnit)
			assert.NotContains(t, history.Body.String(), "qr.alipay.com")
			assert.Equal(t, float64(584), model.GetTopUpByTradeNo(order.TradeNo).Money)

			// A separate pending team order is recovered without a callback.
			setting.LianlianTeamTopUpEnabled = true
			second := lianlianTestPost(t, admin, base+"/pay", strings.Replace(body, "shared-key", "reconcile-key", 1))
			require.Contains(t, second.Body.String(), `"message":"success"`)
			recovery, err := model.GetLianlianTopUpByRequestID(78, "reconcile-key")
			require.NoError(t, err)
			require.NotNil(t, recovery)
			assert.Equal(t, 81, recovery.OperatorUserId)
			require.NoError(t, env.db.Model(recovery).Update("create_time", time.Now().Add(-3*time.Minute).Unix()).Error)
			query = httptest.NewRecorder()
			owner.ServeHTTP(query, httptest.NewRequest(http.MethodGet, base+"/order/"+recovery.TradeNo, nil))
			assert.Contains(t, query.Body.String(), `"status":"pending"`)
			assert.Contains(t, query.Body.String(), `"can_pay":true`)
			env.queryResponse = fmt.Sprintf(`{"ret_code":"0000","ret_msg":"成功","mch_id":%q,"pay_type":"ALIPAY_NATIVE","txn_seqno":%q,"platform_txno":"LL2026101600PLAT","order_amount":"5.84","txn_status":"SUCCESS","pay_method_infos":[{"pay_type":"ALIPAY_NATIVE","amount":"5.84"}]}`, setting.LianlianMchId, recovery.TradeNo)
			setting.LianlianTeamTopUpEnabled = false
			summary, err := ReconcileLianlianTopUpsOnce(context.Background())
			require.NoError(t, err)
			assert.Equal(t, 1, summary.Settled)
			require.NoError(t, env.db.First(&payer, 78).Error)
			assert.Equal(t, 1000000, payer.Quota)

			// Saving the dedicated option allows members to pay even with Epay disabled.
			t.Setenv("BILLING_TEAM_TOPUP_ENABLED", "false")
			options := common.OptionMap
			common.OptionMap = map[string]string{}
			t.Cleanup(func() { common.OptionMap = options })
			settingsBody, err := common.Marshal(saveLianlianSettingsRequest{
				Enabled: true, TeamTopUpEnabled: true, Env: setting.LianlianEnv,
				Gateway: setting.LianlianGateway, MerchantID: setting.LianlianMchId,
				PlatformPublicKey: setting.LianlianPlatformPublicCert,
				BusiType:          setting.LianlianBusiType, RiskCategory: setting.LianlianRiskCategory,
			})
			require.NoError(t, err)
			saved := lianlianTestPost(t, admin, "/option/lianlian/save", string(settingsBody))
			require.Contains(t, saved.Body.String(), `"success":true`)
			require.True(t, setting.LianlianTeamTopUpEnabled)
			var option model.Option
			require.NoError(t, env.db.Where(map[string]any{"key": "LianlianTeamTopUpEnabled"}).First(&option).Error)
			assert.Equal(t, "true", option.Value)
			listingResponse := httptest.NewRecorder()
			admin.ServeHTTP(listingResponse, httptest.NewRequest(http.MethodGet, "/option", nil))
			assert.Contains(t, listingResponse.Body.String(), `"key":"LianlianTeamTopUpEnabled","value":"true"`)
			memberCreated := lianlianTestPost(t, member, base+"/pay", strings.Replace(body, "shared-key", "member-key", 1))
			require.Contains(t, memberCreated.Body.String(), `"message":"success"`)
			memberOrder, err := model.GetLianlianTopUpByRequestID(78, "member-key")
			require.NoError(t, err)
			require.NotNil(t, memberOrder)
			assert.Equal(t, 80, memberOrder.OperatorUserId)
			memberPath := base + "/order/" + memberOrder.TradeNo
			// Turning the option off leaves existing member orders recoverable.
			saved = lianlianTestPost(t, admin, "/option/lianlian/save", strings.Replace(string(settingsBody), `"team_topup_enabled":true`, `"team_topup_enabled":false`, 1))
			require.Contains(t, saved.Body.String(), `"success":true`)
			require.False(t, setting.LianlianTeamTopUpEnabled)
			cancelled = lianlianTestPost(t, member, memberPath+"/cancel", "")
			assert.Contains(t, cancelled.Body.String(), `"status":"cancelled"`)
			notifyBody, signature = lianlianNotifyBody(t, env, memberOrder.TradeNo, "5.84")
			assert.Equal(t, lianlianpay.SuccessResponse, postLianlianNotify(t, member, notifyBody, signature).Body.String())
			require.NoError(t, env.db.First(&payer, 78).Error)
			assert.Equal(t, 1500000, payer.Quota)
			var memberUser model.User
			require.NoError(t, env.db.First(&memberUser, 80).Error)
			assert.Zero(t, memberUser.Quota)
			// A stale in-memory flag cannot bypass the persisted configuration lock.
			setting.LianlianTeamTopUpEnabled = true
			blocked := lianlianTestPost(t, member, base+"/pay", strings.Replace(body, "shared-key", "stale-config", 1))
			assert.Contains(t, blocked.Body.String(), `"message":"error"`)
			stale, err := model.GetLianlianTopUpByRequestID(78, "stale-config")
			require.NoError(t, err)
			assert.Nil(t, stale)
			setting.LianlianTeamTopUpEnabled = false
			personal = lianlianTestPost(t, owner, "/lianlian/pay", strings.Replace(body, "shared-key", "personal-after-disable", 1))
			assert.Contains(t, personal.Body.String(), `"message":"success"`)
			// Both manager roles can create fresh orders with the persisted member switch off.
			for i, manager := range []*gin.Engine{owner, admin} {
				managerBody := strings.Replace(body, "shared-key", fmt.Sprintf("manager-disabled-%d", i), 1)
				quote := lianlianTestPost(t, manager, base+"/amount", managerBody)
				assert.Contains(t, quote.Body.String(), `"amount_cents":584`)
				created := lianlianTestPost(t, manager, base+"/pay", managerBody)
				require.Contains(t, created.Body.String(), `"message":"success"`)
			}
			// The persisted provider-wide switch blocks personal and team orders for everyone.
			require.NoError(t, model.UpdateLianlianOptionsAtomic(map[string]string{"LianlianEnabled": "false"}))
			for _, actor := range []*gin.Engine{owner, admin, member} {
				for _, path := range []string{"/lianlian/pay", base + "/pay"} {
					response := lianlianTestPost(t, actor, path, strings.Replace(body, "shared-key", "provider-disabled", 1))
					assert.NotContains(t, response.Body.String(), `"message":"success"`)
				}
			}
			// A stale enabled cache cannot bypass the persisted provider-wide switch.
			require.NoError(t, model.UpdateLianlianOptionsAtomic(map[string]string{"LianlianEnabled": "false"}))
			setting.LianlianEnabled = true
			for _, actor := range []*gin.Engine{owner, admin} {
				for _, path := range []string{"/lianlian/pay", base + "/pay"} {
					response := lianlianTestPost(t, actor, path, strings.Replace(body, "shared-key", "persisted-provider-disabled", 1))
					assert.Contains(t, response.Body.String(), `"message":"error"`)
				}
			}
			require.NoError(t, env.db.Delete(&model.BillingUnitMember{}, "user_id = ?", 80).Error)
			query = httptest.NewRecorder()
			member.ServeHTTP(query, httptest.NewRequest(http.MethodGet, memberPath, nil))
			assert.Equal(t, http.StatusNotFound, query.Code)
		})
	}
}

func TestLianlianTeamTopUpLookupErrors(t *testing.T) {
	for _, tc := range []struct {
		name       string
		createTeam bool
		failTable  string
		status     int
		code       string
	}{
		{name: "missing team", status: http.StatusNotFound, code: "TEAM_UNAVAILABLE"},
		{name: "missing membership", createTeam: true, status: http.StatusNotFound, code: "TEAM_UNAVAILABLE"},
		{name: "team query failure", failTable: "billing_units", status: http.StatusServiceUnavailable, code: "TEAM_SERVICE_UNAVAILABLE"},
		{name: "membership query failure", createTeam: true, failTable: "billing_unit_members", status: http.StatusServiceUnavailable, code: "TEAM_SERVICE_UNAVAILABLE"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := newLianlianTestEnv(t, lianlianTestCreatePayResponse)
			if tc.createTeam {
				require.NoError(t, env.db.Create(&model.BillingUnit{Id: 8, OwnerUserId: 78, PayerUserId: 79}).Error)
			}
			if tc.failTable != "" {
				require.NoError(t, env.db.Callback().Query().Before("gorm:query").Register("team_lookup_failure", func(tx *gorm.DB) {
					if tx.Statement.Table == tc.failTable {
						tx.AddError(fmt.Errorf("private database connection failure"))
					}
				}))
			}
			router := lianlianTestRouter(lianlianTestUserID)
			for _, endpoint := range []struct{ method, path string }{
				{http.MethodPost, "/billing-units/8/lianlian/amount"},
				{http.MethodPost, "/billing-units/8/lianlian/pay"},
				{http.MethodGet, "/billing-units/8/lianlian/order/test-order"},
				{http.MethodPost, "/billing-units/8/lianlian/order/test-order/cancel"},
			} {
				response := httptest.NewRecorder()
				router.ServeHTTP(response, httptest.NewRequest(endpoint.method, endpoint.path, nil))
				assert.Equal(t, tc.status, response.Code, endpoint.path)
				var body struct {
					Success bool   `json:"success"`
					Code    string `json:"code"`
					Message string `json:"message"`
				}
				require.NoError(t, common.Unmarshal(response.Body.Bytes(), &body))
				assert.False(t, body.Success)
				assert.Equal(t, tc.code, body.Code)
				assert.Equal(t, tc.code, body.Message)
				assert.NotContains(t, response.Body.String(), "private database")
			}
			assert.Zero(t, env.requests)
		})
	}
}
